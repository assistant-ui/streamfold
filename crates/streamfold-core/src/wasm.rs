//! Wasm exports used by `packages/core/src/internal/wasm-runtime.js`.
//!
//! A parser handle is the address of a `WasmParser` that `streamfold_parser_new` boxed
//! as a one-element slice.
//! Every other export takes a handle and is `unsafe` because it trusts the caller to
//! pass a live one: returned by `streamfold_parser_new` on the same instance and not yet
//! passed to `streamfold_parser_free`. The JS runtime upholds this by giving each
//! scanner one handle, clearing it after the single free, and refusing calls after
//! dispose. Wasm runs these exports on one thread and none of them calls back into JS,
//! so no two references to the same parser are ever live at once.

use crate::{StreamError, StreamState, StructuredJsonParser};

const DEPTH_MASK: u32 = 0x00ff_ffff;
const COMPLETE_FLAG: u32 = 1 << 24;
const IN_STRING_FLAG: u32 = 1 << 25;
const PENDING_FLAG: u32 = 1 << 26;
/// The patch buffer holds more than the parser keeps between calls; the
/// caller frees it with `streamfold_parser_release_patches` after reading it.
const RELEASE_FLAG: u32 = 1 << 27;
const ERROR_SHIFT: u32 = 28;
/// Patch bytes built per call. A whole document in one push is processed in
/// batches of this size, so its patches never sit in Wasm memory all at once.
const PATCH_BATCH_BYTES: usize = 64 * 1024;
/// Input capacity a parser keeps between pushes.
const RETAINED_INPUT_BYTES: usize = 64 * 1024;

struct WasmParser {
    parser: StructuredJsonParser,
    input: Vec<u8>,
    input_length: usize,
    resume_at: usize,
    error_offset: usize,
    error_byte: u8,
}

impl WasmParser {
    fn new(max_depth: usize, max_bytes: usize) -> Self {
        Self {
            parser: StructuredJsonParser::with_limits(max_depth, max_bytes),
            input: Vec::new(),
            input_length: 0,
            resume_at: 0,
            error_offset: 0,
            error_byte: 0,
        }
    }

    fn encode_push(&mut self, result: Result<Option<usize>, StreamError>) -> u32 {
        if let Ok(Some(index)) = result {
            self.resume_at = index;
            return encode_state(self.parser.state()) | PENDING_FLAG;
        }
        // Wasm memory never shrinks, so a large chunk's buffer is returned to
        // the allocator for other parsers instead of being kept until finish.
        if self.input.capacity() > RETAINED_INPUT_BYTES {
            self.input = Vec::new();
        }
        self.encode(result.map(|_| self.parser.state()))
    }

    fn encode(&mut self, result: Result<StreamState, StreamError>) -> u32 {
        match result {
            Ok(state) if self.parser.has_spare_patch_capacity() => {
                encode_state(state) | RELEASE_FLAG
            }
            Ok(state) => encode_state(state),
            Err(error) => {
                let code = match error {
                    StreamError::UnexpectedClosing { offset, byte } => {
                        self.error_offset = offset;
                        self.error_byte = byte;
                        1
                    }
                    StreamError::MismatchedClosing { offset, byte } => {
                        self.error_offset = offset;
                        self.error_byte = byte;
                        2
                    }
                    StreamError::TrailingData { offset } => {
                        self.error_offset = offset;
                        3
                    }
                    StreamError::EmptyInput => {
                        self.error_offset = 0;
                        4
                    }
                    StreamError::Incomplete { offset } => {
                        self.error_offset = offset;
                        5
                    }
                    StreamError::InvalidJson { offset } => {
                        self.error_offset = offset;
                        6
                    }
                    StreamError::MaxBytesExceeded { offset, .. } => {
                        self.error_offset = offset;
                        7
                    }
                    StreamError::MaxDepthExceeded { offset, .. } => {
                        self.error_offset = offset;
                        8
                    }
                    StreamError::OutOfMemory { offset } => {
                        self.error_offset = offset;
                        9
                    }
                };
                encode_state(self.parser.state()) | (code << ERROR_SHIFT)
            }
        }
    }
}

fn encode_state(state: StreamState) -> u32 {
    let depth = u32::try_from(state.depth).unwrap_or(u32::MAX) & DEPTH_MASK;
    depth
        | if state.complete { COMPLETE_FLAG } else { 0 }
        | if state.in_string { IN_STRING_FLAG } else { 0 }
}

/// Borrows the parser behind `handle` for the rest of one export call.
///
/// # Safety
///
/// `handle` must be live (see the module docs), and no other reference to the same
/// parser may exist while the returned one is used.
unsafe fn parser_mut<'a>(handle: usize) -> &'a mut WasmParser {
    assert_ne!(handle, 0);
    // SAFETY: a live handle is the pointer `Box::into_raw` returned in
    // `streamfold_parser_new`, to the only element of a boxed slice, and has not been
    // freed, so it is aligned and points to an initialized `WasmParser`. The caller
    // guarantees the borrow is unique.
    unsafe { &mut *(handle as *mut WasmParser) }
}

/// Returns 0 when Wasm memory has no room for another parser.
#[unsafe(no_mangle)]
pub extern "C" fn streamfold_parser_new(max_depth: usize, max_bytes: usize) -> usize {
    // `Box::new` aborts the instance when allocation fails, so the parser is
    // boxed as a one-element slice, whose allocation can fail with an error.
    let mut parser = Vec::new();
    if parser.try_reserve_exact(1).is_err() {
        return 0;
    }
    parser.push(WasmParser::new(max_depth, max_bytes));
    Box::into_raw(parser.into_boxed_slice()).cast::<WasmParser>() as usize
}

/// # Safety
///
/// `handle` must be 0 or live, and must not be used again after this call.
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_free(handle: usize) {
    if handle != 0 {
        let parser = std::ptr::slice_from_raw_parts_mut(handle as *mut WasmParser, 1);
        // SAFETY: a live handle is the start of the one-element boxed slice that
        // `streamfold_parser_new` leaked and has not been freed, and the caller never
        // uses it again, so this reclaims the only owner exactly once.
        unsafe {
            drop(Box::from_raw(parser));
        }
    }
}

/// Returns 0 when Wasm memory has no room for `capacity` input bytes.
///
/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_input(handle: usize, capacity: usize) -> usize {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    let additional = capacity.saturating_sub(parser.input.len());
    if parser.input.try_reserve_exact(additional).is_err() {
        return 0;
    }
    parser.input.resize(capacity, 0);
    parser.input.as_mut_ptr() as usize
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_push(handle: usize, length: usize) -> u32 {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    assert!(length <= parser.input.len());
    parser.input_length = length;
    let result = parser
        .parser
        .push_bounded(&parser.input[..length], PATCH_BATCH_BYTES);
    parser.encode_push(result)
}

/// Continues a push that returned `PENDING_FLAG`, after its patches were read.
///
/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_resume(handle: usize) -> u32 {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    let result = parser.parser.resume(
        &parser.input[..parser.input_length],
        parser.resume_at,
        PATCH_BATCH_BYTES,
    );
    parser.encode_push(result)
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_finish(handle: usize) -> u32 {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.input = Vec::new();
    let result = parser.parser.finish();
    parser.encode(result)
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_state(handle: usize) -> u32 {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    encode_state(parser.parser.state())
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_bytes_seen(handle: usize) -> usize {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.parser.state().bytes_seen
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_error_offset(handle: usize) -> usize {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.error_offset
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_error_byte(handle: usize) -> u32 {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.error_byte.into()
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_output(handle: usize) -> usize {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.parser.patch_bytes().as_ptr() as usize
}

/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_output_len(handle: usize) -> usize {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.parser.patch_bytes().len()
}

/// Frees the patches of a call that returned `RELEASE_FLAG`, after they were read.
///
/// # Safety
///
/// `handle` must be live (see the module docs).
#[unsafe(no_mangle)]
pub unsafe extern "C" fn streamfold_parser_release_patches(handle: usize) {
    // SAFETY: the caller passes a live handle, and this is the only borrow of it.
    let parser = unsafe { parser_mut(handle) };
    parser.parser.release_patches();
}
