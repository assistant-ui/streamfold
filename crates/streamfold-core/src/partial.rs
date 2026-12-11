use crate::{JsonStreamParser, StreamError, StreamState, is_json_whitespace, reserve};

const PATCH_SET_OBJECT: u8 = 0;
const PATCH_SET_ARRAY: u8 = 1;
const PATCH_SET_STRING: u8 = 2;
const PATCH_APPEND_STRING: u8 = 3;
const PATCH_SET_NUMBER: u8 = 4;
const PATCH_SET_TRUE: u8 = 5;
const PATCH_SET_FALSE: u8 = 6;
const PATCH_SET_NULL: u8 = 7;
const PATCH_COMPLETE: u8 = 8;
const PATCH_INVALIDATE: u8 = 9;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RootState {
    Value,
    AfterValue,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ObjectState {
    FirstKeyOrEnd,
    KeyAfterComma,
    Colon,
    Value,
    CommaOrEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ArrayState {
    FirstValueOrEnd,
    ValueAfterComma,
    CommaOrEnd,
}

#[derive(Debug)]
enum Frame {
    Object {
        state: ObjectState,
        key: Option<Vec<u16>>,
    },
    Array {
        state: ArrayState,
        next_index: u32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Expected {
    RootValue,
    RootAfterValue,
    ObjectKeyOrEnd,
    ObjectKey,
    ObjectColon,
    ObjectValue,
    ObjectCommaOrEnd,
    ArrayValueOrEnd,
    ArrayValue,
    ArrayCommaOrEnd,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StringRole {
    Key,
    Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EscapeState {
    None,
    Escape,
    Unicode { value: u16, digits: u8 },
}

#[derive(Debug)]
struct StringToken {
    role: StringRole,
    units: Vec<u16>,
    delta: Vec<u16>,
    raw_utf8: Vec<u8>,
    escape: EscapeState,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StringStep {
    Continue,
    Closed,
}

impl StringToken {
    fn new(role: StringRole) -> Self {
        Self {
            role,
            units: Vec::new(),
            delta: Vec::new(),
            raw_utf8: Vec::new(),
            escape: EscapeState::None,
        }
    }

    fn consume(&mut self, byte: u8, offset: usize) -> Result<StringStep, StreamError> {
        match self.escape {
            EscapeState::None => match byte {
                b'"' => {
                    self.flush_utf8(offset, true)?;
                    Ok(StringStep::Closed)
                }
                b'\\' => {
                    self.flush_utf8(offset, true)?;
                    self.escape = EscapeState::Escape;
                    Ok(StringStep::Continue)
                }
                0x00..=0x1f => Err(StreamError::InvalidJson { offset }),
                _ => {
                    reserve(&mut self.raw_utf8, 1, offset)?;
                    self.raw_utf8.push(byte);
                    Ok(StringStep::Continue)
                }
            },
            EscapeState::Escape => {
                match byte {
                    b'"' | b'\\' | b'/' => self.push_unit(byte.into(), offset)?,
                    b'b' => self.push_unit(0x0008, offset)?,
                    b'f' => self.push_unit(0x000c, offset)?,
                    b'n' => self.push_unit(0x000a, offset)?,
                    b'r' => self.push_unit(0x000d, offset)?,
                    b't' => self.push_unit(0x0009, offset)?,
                    b'u' => {
                        self.escape = EscapeState::Unicode {
                            value: 0,
                            digits: 0,
                        };
                        return Ok(StringStep::Continue);
                    }
                    _ => return Err(StreamError::InvalidJson { offset }),
                }
                self.escape = EscapeState::None;
                Ok(StringStep::Continue)
            }
            EscapeState::Unicode {
                mut value,
                mut digits,
            } => {
                let Some(hex) = hex_value(byte) else {
                    return Err(StreamError::InvalidJson { offset });
                };
                value = (value << 4) | u16::from(hex);
                digits += 1;
                if digits == 4 {
                    self.push_unit(value, offset)?;
                    self.escape = EscapeState::None;
                } else {
                    self.escape = EscapeState::Unicode { value, digits };
                }
                Ok(StringStep::Continue)
            }
        }
    }

    fn flush_chunk(&mut self, offset: usize) -> Result<(), StreamError> {
        self.flush_utf8(offset, false)
    }

    fn flush_utf8(&mut self, offset: usize, terminated: bool) -> Result<(), StreamError> {
        if self.raw_utf8.is_empty() {
            return Ok(());
        }

        let units = match self.role {
            StringRole::Key => &mut self.units,
            StringRole::Value => &mut self.delta,
        };
        // Each UTF-8 byte becomes at most one UTF-16 unit.
        reserve(units, self.raw_utf8.len(), offset)?;
        match std::str::from_utf8(&self.raw_utf8) {
            Ok(text) => {
                extend_utf16(units, text);
                release(&mut self.raw_utf8, RETAINED_SCRATCH_BYTES);
                Ok(())
            }
            Err(error) => {
                let valid = error.valid_up_to();
                if valid > 0 {
                    extend_utf16(
                        units,
                        std::str::from_utf8(&self.raw_utf8[..valid]).expect("valid UTF-8 prefix"),
                    );
                    self.raw_utf8.drain(..valid);
                    if self.raw_utf8.capacity() > RETAINED_SCRATCH_BYTES {
                        // The bytes of a split character move to a new buffer
                        // so the large one is freed whole, as in `release`.
                        let mut rest = Vec::new();
                        reserve(&mut rest, self.raw_utf8.len(), offset)?;
                        rest.extend_from_slice(&self.raw_utf8);
                        self.raw_utf8 = rest;
                    }
                }
                if terminated || error.error_len().is_some() {
                    Err(StreamError::InvalidJson {
                        offset: offset.saturating_sub(self.raw_utf8.len()),
                    })
                } else {
                    Ok(())
                }
            }
        }
    }

    fn push_unit(&mut self, unit: u16, offset: usize) -> Result<(), StreamError> {
        let units = match self.role {
            StringRole::Key => &mut self.units,
            StringRole::Value => &mut self.delta,
        };
        reserve(units, 1, offset)?;
        units.push(unit);
        Ok(())
    }
}

/// Capacity, in bytes, that a scratch buffer keeps once its contents have been
/// handed on. Without a cap, one long string would keep its UTF-8 copy and its
/// UTF-16 text allocated until its parser is freed.
const RETAINED_SCRATCH_BYTES: usize = 64 * 1024;

/// Empties a buffer whose contents were handed on. One larger than `retained`
/// bytes is freed whole: shrinking it would keep its first bytes in place and
/// split the freed block, so the next long string, in any parser, could not
/// reuse it and Wasm memory would grow again.
fn release<T>(buffer: &mut Vec<T>, retained: usize) {
    buffer.clear();
    if buffer.capacity() * std::mem::size_of::<T>() > retained {
        *buffer = Vec::new();
    }
}

/// Appends `text` as UTF-16 into capacity the caller reserved.
fn extend_utf16(units: &mut Vec<u16>, text: &str) {
    if text.is_ascii() {
        units.extend(text.bytes().map(u16::from));
    } else {
        units.extend(text.encode_utf16());
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LiteralKind {
    True,
    False,
    Null,
}

impl LiteralKind {
    fn bytes(self) -> &'static [u8] {
        match self {
            Self::True => b"true",
            Self::False => b"false",
            Self::Null => b"null",
        }
    }

    fn patch(self) -> u8 {
        match self {
            Self::True => PATCH_SET_TRUE,
            Self::False => PATCH_SET_FALSE,
            Self::Null => PATCH_SET_NULL,
        }
    }
}

#[derive(Debug)]
struct LiteralToken {
    kind: LiteralKind,
    matched: usize,
}

/// Patch capacity a parser keeps between calls.
const RETAINED_PATCH_BYTES: usize = 64 * 1024;
/// A completion patch whose path is shared with the previous patch.
const COMPLETE_PATCH_BYTES: usize = 5;

/// Significant digits kept in partial patches for long numbers. Every midpoint
/// between adjacent doubles has at most 768 significant decimal digits, so
/// keeping more than that and appending a nonzero digit when any dropped digit
/// is nonzero rounds to the same double as the full prefix.
const NUMBER_PATCH_DIGITS: usize = 800;
/// Exponents beyond this already round every prefix to zero or infinity.
const NUMBER_EXPONENT_LIMIT: i64 = 1_000_000_000_000_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum NumberState {
    Start,
    Sign,
    Zero,
    Integer,
    Point,
    Fraction,
    Exponent,
    ExponentSign,
    ExponentDigits,
    Invalid,
}

#[derive(Debug)]
struct NumberToken {
    raw: Vec<u8>,
    state: NumberState,
    /// Length of the longest valid JSON number prefix of `raw`, or zero.
    valid_length: usize,
    emitted_length: usize,
    /// `raw[digits_start..digits_end]` holds the kept significant digits,
    /// possibly with the decimal point between them.
    digits_start: usize,
    digits_end: usize,
    significant_digits: usize,
    /// A nonzero significant digit was dropped after `NUMBER_PATCH_DIGITS`.
    truncated: bool,
    /// The mantissa equals `0.<significant digits> * 10^point`.
    point: i64,
    exponent: i64,
    exponent_negative: bool,
}

impl NumberToken {
    fn new(byte: u8, offset: usize) -> Result<Self, StreamError> {
        let mut number = Self {
            raw: Vec::new(),
            state: NumberState::Start,
            valid_length: 0,
            emitted_length: 0,
            digits_start: 0,
            digits_end: 0,
            significant_digits: 0,
            truncated: false,
            point: 0,
            exponent: 0,
            exponent_negative: false,
        };
        number.push(byte, offset)?;
        Ok(number)
    }

    fn push(&mut self, byte: u8, offset: usize) -> Result<(), StreamError> {
        reserve(&mut self.raw, 1, offset)?;
        let index = self.raw.len();
        self.raw.push(byte);
        self.state = match (self.state, byte) {
            (NumberState::Start, b'-') => NumberState::Sign,
            (NumberState::Start | NumberState::Sign, b'0') => NumberState::Zero,
            (NumberState::Start | NumberState::Sign | NumberState::Integer, b'0'..=b'9') => {
                self.point += 1;
                self.push_significant_digit(index, byte);
                NumberState::Integer
            }
            (NumberState::Zero | NumberState::Integer, b'.') => NumberState::Point,
            (NumberState::Point | NumberState::Fraction, b'0'..=b'9') => {
                if self.significant_digits == 0 && byte == b'0' {
                    self.point -= 1;
                } else {
                    self.push_significant_digit(index, byte);
                }
                NumberState::Fraction
            }
            (NumberState::Zero | NumberState::Integer | NumberState::Fraction, b'e' | b'E') => {
                NumberState::Exponent
            }
            (NumberState::Exponent, b'+') => NumberState::ExponentSign,
            (NumberState::Exponent, b'-') => {
                self.exponent_negative = true;
                NumberState::ExponentSign
            }
            (
                NumberState::Exponent | NumberState::ExponentSign | NumberState::ExponentDigits,
                b'0'..=b'9',
            ) => {
                self.exponent =
                    (self.exponent * 10 + i64::from(byte - b'0')).min(NUMBER_EXPONENT_LIMIT);
                NumberState::ExponentDigits
            }
            _ => NumberState::Invalid,
        };
        if matches!(
            self.state,
            NumberState::Zero
                | NumberState::Integer
                | NumberState::Fraction
                | NumberState::ExponentDigits
        ) {
            self.valid_length = self.raw.len();
        }
        Ok(())
    }

    fn push_significant_digit(&mut self, index: usize, byte: u8) {
        if self.significant_digits == 0 {
            self.digits_start = index;
        }
        self.significant_digits += 1;
        if self.significant_digits <= NUMBER_PATCH_DIGITS {
            self.digits_end = index + 1;
        } else if byte != b'0' {
            self.truncated = true;
        }
    }

    fn is_valid(&self) -> bool {
        self.valid_length == self.raw.len()
    }

    /// Bytes `write_partial_value` writes at most: the longest valid prefix,
    /// or a sign, `0.`, the kept digits, a rounding digit, `e`, and an `i64`
    /// exponent of at most 20 bytes. The rewritten form can be longer than a
    /// prefix just past `NUMBER_PATCH_DIGITS`, so it is not capped by it.
    fn partial_value_bound(&self) -> usize {
        if self.valid_length <= NUMBER_PATCH_DIGITS {
            self.valid_length
        } else {
            NUMBER_PATCH_DIGITS + 32
        }
    }

    /// Writes text that `Number()` parses to the same value as the longest
    /// valid prefix, in at most `NUMBER_PATCH_DIGITS` plus a few bytes.
    fn write_partial_value(&self, output: &mut Vec<u8>) {
        if self.valid_length <= NUMBER_PATCH_DIGITS {
            output.extend_from_slice(&self.raw[..self.valid_length]);
            return;
        }
        if self.raw[0] == b'-' {
            output.push(b'-');
        }
        if self.significant_digits == 0 {
            output.push(b'0');
            return;
        }
        output.extend_from_slice(b"0.");
        output.extend(
            self.raw[self.digits_start..self.digits_end]
                .iter()
                .copied()
                .filter(|&byte| byte != b'.'),
        );
        if self.truncated {
            output.push(b'1');
        } else {
            while output.last() == Some(&b'0') {
                output.pop();
            }
        }
        output.push(b'e');
        let exponent = if self.exponent_negative {
            self.point - self.exponent
        } else {
            self.point + self.exponent
        };
        write_i64(output, exponent);
    }
}

#[derive(Debug)]
enum Token {
    None,
    String(StringToken),
    Literal(LiteralToken),
    Number(NumberToken),
}

#[derive(Debug)]
pub struct PartialValueParser {
    root: RootState,
    stack: Vec<Frame>,
    token: Token,
    bytes_seen: usize,
    output: Vec<u8>,
    // Leading segments of the current path that the reader already holds from
    // the previous encoded path, so only the changed suffix is written.
    shared_path: usize,
}

impl Default for PartialValueParser {
    fn default() -> Self {
        Self {
            root: RootState::Value,
            stack: Vec::new(),
            token: Token::None,
            bytes_seen: 0,
            output: Vec::new(),
            shared_path: 0,
        }
    }
}

impl PartialValueParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<(), StreamError> {
        self.push_from(chunk, 0, usize::MAX).map(|_| ())
    }

    /// Processes `chunk[start..]` until the chunk ends or at least
    /// `patch_limit` patch bytes are pending. Returns the index to continue
    /// from when it stops early. Reading the patches after each call and
    /// continuing from that index yields the same patches, in the same order,
    /// as one `push` of the whole chunk.
    pub fn push_from(
        &mut self,
        chunk: &[u8],
        start: usize,
        patch_limit: usize,
    ) -> Result<Option<usize>, StreamError> {
        // The batches of one chunk reuse the buffer the reader has just read.
        if start == 0 {
            self.release_patches();
        } else {
            self.output.clear();
        }
        let result = self.push_chunk(chunk, start, patch_limit);
        if result.is_err() {
            // The reader discards output from a failed call.
            self.shared_path = 0;
        }
        result
    }

    /// Discards the patches of the last call once they have been read. Wasm
    /// memory never shrinks, so a patch buffer larger than
    /// `RETAINED_PATCH_BYTES` is returned to the allocator for other parsers.
    /// Without this, a long string's UTF-16 patch stays allocated until the
    /// next call, which an unfinished stream may never make.
    pub fn release_patches(&mut self) {
        release(&mut self.output, RETAINED_PATCH_BYTES);
    }

    /// Whether `release_patches` would free memory.
    pub fn has_spare_patch_capacity(&self) -> bool {
        self.output.capacity() > RETAINED_PATCH_BYTES
    }

    fn push_chunk(
        &mut self,
        chunk: &[u8],
        start: usize,
        patch_limit: usize,
    ) -> Result<Option<usize>, StreamError> {
        let mut index = start;
        while index < chunk.len() {
            if let Token::String(string) = &mut self.token
                && string.escape == EscapeState::None
            {
                let remaining = &chunk[index..];
                let length = remaining
                    .iter()
                    .position(|&byte| byte == b'"' || byte == b'\\' || byte < 0x20)
                    .unwrap_or(remaining.len());
                reserve(&mut string.raw_utf8, length, self.bytes_seen)?;
                string.raw_utf8.extend_from_slice(&remaining[..length]);
                index += length;
                self.bytes_seen += length;
                if index == chunk.len() {
                    break;
                }
            }
            let byte = chunk[index];
            let offset = self.bytes_seen;
            index += 1;
            self.bytes_seen += 1;
            self.consume(byte, offset)?;
            if self.output.len() >= patch_limit && index < chunk.len() {
                return Ok(Some(index));
            }
        }
        self.flush_partial(chunk.len())?;
        Ok(None)
    }

    pub fn finish(&mut self) -> Result<(), StreamError> {
        self.release_patches();
        let result = self.finish_value();
        if result.is_err() {
            self.shared_path = 0;
        }
        result
    }

    fn finish_value(&mut self) -> Result<(), StreamError> {
        match std::mem::replace(&mut self.token, Token::None) {
            Token::None => {}
            Token::Number(number) => {
                if !number.is_valid() {
                    self.token = Token::Number(number);
                    return Err(StreamError::InvalidJson {
                        offset: self.bytes_seen,
                    });
                }
                self.emit_number_if_changed(&number)?;
                self.emit_complete()?;
                self.complete_value()?;
            }
            Token::Literal(literal) => {
                self.token = Token::Literal(literal);
                return Err(StreamError::InvalidJson {
                    offset: self.bytes_seen,
                });
            }
            Token::String(string) => {
                self.token = Token::String(string);
                return Err(StreamError::Incomplete {
                    offset: self.bytes_seen,
                });
            }
        }

        if self.root != RootState::AfterValue || !self.stack.is_empty() {
            return Err(StreamError::Incomplete {
                offset: self.bytes_seen,
            });
        }
        self.output.shrink_to_fit();
        Ok(())
    }

    pub fn patch_bytes(&self) -> &[u8] {
        &self.output
    }

    fn consume(&mut self, byte: u8, offset: usize) -> Result<(), StreamError> {
        // Number bytes update the token in place instead of moving it out.
        if let Token::Number(number) = &mut self.token
            && is_number_byte(byte)
        {
            return number.push(byte, offset);
        }
        let token = std::mem::replace(&mut self.token, Token::None);
        match token {
            Token::None => self.consume_structural(byte, offset),
            Token::String(mut string) => match string.consume(byte, offset)? {
                StringStep::Continue => {
                    self.token = Token::String(string);
                    Ok(())
                }
                StringStep::Closed => self.complete_string(string),
            },
            Token::Literal(mut literal) => {
                let expected = literal.kind.bytes();
                if byte != expected[literal.matched] {
                    self.token = Token::Literal(literal);
                    return Err(StreamError::InvalidJson { offset });
                }
                literal.matched += 1;
                if literal.matched == expected.len() {
                    self.complete_value()
                } else {
                    self.token = Token::Literal(literal);
                    Ok(())
                }
            }
            Token::Number(number) => {
                if !number.is_valid() {
                    self.token = Token::Number(number);
                    return Err(StreamError::InvalidJson { offset });
                }
                self.emit_number_if_changed(&number)?;
                self.emit_complete()?;
                self.complete_value()?;
                self.consume_structural(byte, offset)
            }
        }
    }

    fn consume_structural(&mut self, byte: u8, offset: usize) -> Result<(), StreamError> {
        if is_json_whitespace(byte) {
            return Ok(());
        }

        match self.expected() {
            Expected::RootValue
            | Expected::ObjectValue
            | Expected::ArrayValueOrEnd
            | Expected::ArrayValue => {
                if self.expected() == Expected::ArrayValueOrEnd && byte == b']' {
                    return self.close_array(offset);
                }
                self.start_value(byte, offset)
            }
            Expected::RootAfterValue => Err(StreamError::TrailingData { offset }),
            Expected::ObjectKeyOrEnd => {
                if byte == b'}' {
                    self.close_object(offset)
                } else if byte == b'"' {
                    self.token = Token::String(StringToken::new(StringRole::Key));
                    Ok(())
                } else {
                    Err(StreamError::InvalidJson { offset })
                }
            }
            Expected::ObjectKey => {
                if byte == b'"' {
                    self.token = Token::String(StringToken::new(StringRole::Key));
                    Ok(())
                } else {
                    Err(StreamError::InvalidJson { offset })
                }
            }
            Expected::ObjectColon => {
                if byte != b':' {
                    return Err(StreamError::InvalidJson { offset });
                }
                let Some(Frame::Object { state, .. }) = self.stack.last_mut() else {
                    unreachable!();
                };
                *state = ObjectState::Value;
                Ok(())
            }
            Expected::ObjectCommaOrEnd => match byte {
                b',' => {
                    let Some(Frame::Object { state, .. }) = self.stack.last_mut() else {
                        unreachable!();
                    };
                    *state = ObjectState::KeyAfterComma;
                    Ok(())
                }
                b'}' => self.close_object(offset),
                _ => Err(StreamError::InvalidJson { offset }),
            },
            Expected::ArrayCommaOrEnd => match byte {
                b',' => {
                    let Some(Frame::Array { state, .. }) = self.stack.last_mut() else {
                        unreachable!();
                    };
                    *state = ArrayState::ValueAfterComma;
                    Ok(())
                }
                b']' => self.close_array(offset),
                _ => Err(StreamError::InvalidJson { offset }),
            },
        }
    }

    fn start_value(&mut self, byte: u8, offset: usize) -> Result<(), StreamError> {
        self.check_value_slot()?;
        match byte {
            b'{' => {
                self.emit_path_patch(PATCH_SET_OBJECT)?;
                self.push_frame(Frame::Object {
                    state: ObjectState::FirstKeyOrEnd,
                    key: None,
                })?;
            }
            b'[' => {
                self.emit_path_patch(PATCH_SET_ARRAY)?;
                self.push_frame(Frame::Array {
                    state: ArrayState::FirstValueOrEnd,
                    next_index: 0,
                })?;
            }
            b'"' => {
                self.emit_path_patch(PATCH_SET_STRING)?;
                self.token = Token::String(StringToken::new(StringRole::Value));
            }
            b't' => self.start_literal(LiteralKind::True)?,
            b'f' => self.start_literal(LiteralKind::False)?,
            b'n' => self.start_literal(LiteralKind::Null)?,
            b'-' | b'0'..=b'9' => {
                self.token = Token::Number(NumberToken::new(byte, offset)?);
            }
            _ => return Err(StreamError::InvalidJson { offset }),
        }
        Ok(())
    }

    fn start_literal(&mut self, kind: LiteralKind) -> Result<(), StreamError> {
        self.emit_path_patch(kind.patch())?;
        self.emit_complete()?;
        self.token = Token::Literal(LiteralToken { kind, matched: 1 });
        Ok(())
    }

    fn push_frame(&mut self, frame: Frame) -> Result<(), StreamError> {
        reserve(&mut self.stack, 1, self.bytes_seen)?;
        self.unshare_path_from(self.stack.len());
        self.stack.push(frame);
        Ok(())
    }

    fn pop_frame(&mut self) -> Option<Frame> {
        let frame = self.stack.pop();
        self.unshare_path_from(self.stack.len());
        frame
    }

    /// Marks path segments from `depth` onward as changed since the last
    /// encoded path. Segment `depth` is the key or index held by frame `depth`.
    fn unshare_path_from(&mut self, depth: usize) {
        self.shared_path = self.shared_path.min(depth);
    }

    fn complete_string(&mut self, mut string: StringToken) -> Result<(), StreamError> {
        match string.role {
            StringRole::Key => {
                self.unshare_path_from(self.stack.len() - 1);
                let Some(Frame::Object { state, key, .. }) = self.stack.last_mut() else {
                    unreachable!();
                };
                // The key stays allocated while its object is open, so a long
                // one drops the spare capacity it grew while streaming.
                if string.units.capacity() > RETAINED_SCRATCH_BYTES / 2 {
                    string.units.shrink_to_fit();
                }
                *key = Some(string.units);
                *state = ObjectState::Colon;
                Ok(())
            }
            StringRole::Value => {
                if !string.delta.is_empty() {
                    self.emit_string_append(&string.delta)?;
                }
                self.emit_complete()?;
                self.complete_value()
            }
        }
    }

    fn complete_value(&mut self) -> Result<(), StreamError> {
        let Some(depth) = self.stack.len().checked_sub(1) else {
            self.root = RootState::AfterValue;
            return Ok(());
        };
        self.unshare_path_from(depth);
        let frame = &mut self.stack[depth];

        match frame {
            Frame::Object { state, key, .. } if *state == ObjectState::Value => {
                *state = ObjectState::CommaOrEnd;
                *key = None;
                Ok(())
            }
            Frame::Array {
                state, next_index, ..
            } if matches!(
                state,
                ArrayState::FirstValueOrEnd | ArrayState::ValueAfterComma
            ) =>
            {
                *state = ArrayState::CommaOrEnd;
                *next_index = next_index.checked_add(1).ok_or(StreamError::InvalidJson {
                    offset: self.bytes_seen,
                })?;
                Ok(())
            }
            _ => Err(StreamError::InvalidJson {
                offset: self.bytes_seen,
            }),
        }
    }

    fn close_object(&mut self, offset: usize) -> Result<(), StreamError> {
        let Some(Frame::Object { state, .. }) = self.stack.last() else {
            return Err(StreamError::InvalidJson { offset });
        };
        if !matches!(state, ObjectState::FirstKeyOrEnd | ObjectState::CommaOrEnd) {
            return Err(StreamError::InvalidJson { offset });
        }
        let Some(Frame::Object { .. }) = self.pop_frame() else {
            unreachable!();
        };
        self.emit_complete()?;
        self.complete_value()
    }

    fn close_array(&mut self, offset: usize) -> Result<(), StreamError> {
        let Some(Frame::Array { state, .. }) = self.stack.last() else {
            return Err(StreamError::InvalidJson { offset });
        };
        if !matches!(state, ArrayState::FirstValueOrEnd | ArrayState::CommaOrEnd) {
            return Err(StreamError::InvalidJson { offset });
        }
        let Some(Frame::Array { .. }) = self.pop_frame() else {
            unreachable!();
        };
        self.emit_complete()?;
        self.complete_value()
    }

    fn expected(&self) -> Expected {
        let Some(frame) = self.stack.last() else {
            return match self.root {
                RootState::Value => Expected::RootValue,
                RootState::AfterValue => Expected::RootAfterValue,
            };
        };

        match frame {
            Frame::Object { state, .. } => match state {
                ObjectState::FirstKeyOrEnd => Expected::ObjectKeyOrEnd,
                ObjectState::KeyAfterComma => Expected::ObjectKey,
                ObjectState::Colon => Expected::ObjectColon,
                ObjectState::Value => Expected::ObjectValue,
                ObjectState::CommaOrEnd => Expected::ObjectCommaOrEnd,
            },
            Frame::Array { state, .. } => match state {
                ArrayState::FirstValueOrEnd => Expected::ArrayValueOrEnd,
                ArrayState::ValueAfterComma => Expected::ArrayValue,
                ArrayState::CommaOrEnd => Expected::ArrayCommaOrEnd,
            },
        }
    }

    /// Checks that the next value has a path: the current key of every
    /// object frame and the next index of every array frame, root first.
    fn check_value_slot(&self) -> Result<(), StreamError> {
        let Some(frame) = self.stack.last() else {
            return if self.root == RootState::Value {
                Ok(())
            } else {
                Err(StreamError::TrailingData {
                    offset: self.bytes_seen.saturating_sub(1),
                })
            };
        };

        match frame {
            Frame::Object {
                state: ObjectState::Value,
                key: Some(_),
            }
            | Frame::Array {
                state: ArrayState::FirstValueOrEnd | ArrayState::ValueAfterComma,
                ..
            } => Ok(()),
            _ => Err(StreamError::InvalidJson {
                offset: self.bytes_seen.saturating_sub(1),
            }),
        }
    }

    fn flush_partial(&mut self, chunk_length: usize) -> Result<(), StreamError> {
        let offset = self.bytes_seen.saturating_sub(chunk_length);
        match std::mem::replace(&mut self.token, Token::None) {
            Token::String(mut string) => {
                let mut flushed = string.flush_chunk(offset);
                if flushed.is_ok() && string.role == StringRole::Value && !string.delta.is_empty() {
                    flushed = self.emit_string_append(&string.delta);
                    release(&mut string.delta, RETAINED_SCRATCH_BYTES);
                }
                self.token = Token::String(string);
                flushed?;
            }
            Token::Number(mut number) => {
                if number.raw == b"-" {
                    self.emit_path_patch(PATCH_INVALIDATE)?;
                }
                if number.valid_length != 0 && number.valid_length != number.emitted_length {
                    self.emit_path_patch(PATCH_SET_NUMBER)?;
                    let bound = 4 + number.partial_value_bound();
                    reserve(&mut self.output, bound, self.bytes_seen)?;
                    let length_offset = self.output.len();
                    write_u32(&mut self.output, 0);
                    number.write_partial_value(&mut self.output);
                    let length = self.output.len() - length_offset - 4;
                    let length = u32::try_from(length).unwrap_or(u32::MAX);
                    self.output[length_offset..length_offset + 4]
                        .copy_from_slice(&length.to_le_bytes());
                    number.emitted_length = number.valid_length;
                }
                self.token = Token::Number(number);
            }
            token => self.token = token,
        }
        Ok(())
    }

    fn emit_number_if_changed(&mut self, number: &NumberToken) -> Result<(), StreamError> {
        if number.raw.len() != number.emitted_length {
            self.emit_number(&number.raw)?;
        }
        Ok(())
    }

    /// Writes an operation and the current value path. The path starts with
    /// the number of segments shared with the previous encoded path, then its
    /// length, then only the segments after the shared prefix. A key's text is
    /// therefore written once per key, not once per patch below it.
    fn emit_path_patch(&mut self, operation: u8) -> Result<(), StreamError> {
        let clamp = |value: usize| u16::try_from(value).unwrap_or(u16::MAX);
        let length = clamp(self.stack.len());
        let shared = clamp(self.shared_path).min(length);
        let segments = &self.stack[usize::from(shared)..usize::from(length)];
        let size = segments.iter().fold(5, |size, frame| match frame {
            Frame::Object { key, .. } => size + 5 + key.as_deref().map_or(0, <[u16]>::len) * 2,
            Frame::Array { .. } => size + 5,
        });
        reserve(&mut self.output, size, self.bytes_seen)?;
        self.output.push(operation);
        self.output.extend_from_slice(&shared.to_le_bytes());
        self.output.extend_from_slice(&length.to_le_bytes());
        for frame in segments {
            match frame {
                Frame::Object { key, .. } => {
                    let units = key.as_deref().unwrap_or_default();
                    self.output.push(0);
                    write_u32(&mut self.output, units.len());
                    for &unit in units {
                        self.output.extend_from_slice(&unit.to_le_bytes());
                    }
                }
                Frame::Array { next_index, .. } => {
                    self.output.push(1);
                    self.output.extend_from_slice(&next_index.to_le_bytes());
                }
            }
        }
        self.shared_path = usize::from(length);
        Ok(())
    }

    fn emit_string_append(&mut self, units: &[u16]) -> Result<(), StreamError> {
        self.emit_path_patch(PATCH_APPEND_STRING)?;
        // Reserving exactly, plus room for the completion patch that often
        // follows, keeps a long string from doubling the buffer past its size.
        self.output
            .try_reserve_exact(4 + units.len() * 2 + COMPLETE_PATCH_BYTES)
            .map_err(|_| StreamError::OutOfMemory {
                offset: self.bytes_seen,
            })?;
        write_u32(&mut self.output, units.len());
        for &unit in units {
            self.output.extend_from_slice(&unit.to_le_bytes());
        }
        Ok(())
    }

    fn emit_number(&mut self, number: &[u8]) -> Result<(), StreamError> {
        self.emit_path_patch(PATCH_SET_NUMBER)?;
        reserve(&mut self.output, 4 + number.len(), self.bytes_seen)?;
        write_u32(&mut self.output, number.len());
        self.output.extend_from_slice(number);
        Ok(())
    }

    fn emit_complete(&mut self) -> Result<(), StreamError> {
        self.emit_path_patch(PATCH_COMPLETE)
    }
}

#[derive(Debug, Default)]
pub struct StructuredJsonParser {
    scanner: JsonStreamParser,
    values: PartialValueParser,
}

impl StructuredJsonParser {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn with_limits(max_depth: usize, max_bytes: usize) -> Self {
        Self {
            scanner: JsonStreamParser::with_limits(max_depth, max_bytes),
            values: PartialValueParser::new(),
        }
    }

    pub fn push(&mut self, chunk: &[u8]) -> Result<StreamState, StreamError> {
        let state = self.scan(chunk)?;
        self.values.push(chunk)?;
        Ok(state)
    }

    /// Validates the whole chunk, then builds patches until `patch_limit`
    /// bytes are pending. A returned index means more patches remain; read
    /// these, then call `resume` with the same chunk and that index.
    pub fn push_bounded(
        &mut self,
        chunk: &[u8],
        patch_limit: usize,
    ) -> Result<Option<usize>, StreamError> {
        self.scan(chunk)?;
        self.values.push_from(chunk, 0, patch_limit)
    }

    /// Checks the whole chunk's structure and limits before any patch is
    /// built. The scanner does not check every byte, so when it rejects one,
    /// the bytes before it are parsed first and an error there is reported
    /// instead. That is the error the same input reports when it is pushed in
    /// smaller chunks.
    fn scan(&mut self, chunk: &[u8]) -> Result<StreamState, StreamError> {
        let start = self.scanner.bytes_seen;
        let error = match self.scanner.push(chunk) {
            Ok(state) => return Ok(state),
            Err(error) => error,
        };
        let checked = &chunk[..error.offset().saturating_sub(start).min(chunk.len())];
        let mut next = (!checked.is_empty()).then_some(0);
        while let Some(index) = next {
            next = self
                .values
                .push_from(checked, index, RETAINED_PATCH_BYTES)?;
        }
        // The caller discards the patches of a failed call.
        self.values.shared_path = 0;
        Err(error)
    }

    pub fn resume(
        &mut self,
        chunk: &[u8],
        start: usize,
        patch_limit: usize,
    ) -> Result<Option<usize>, StreamError> {
        self.values.push_from(chunk, start, patch_limit)
    }

    pub fn finish(&mut self) -> Result<StreamState, StreamError> {
        let state = self.scanner.finish()?;
        self.values.finish()?;
        Ok(state)
    }

    pub fn state(&self) -> StreamState {
        self.scanner.state()
    }

    pub fn patch_bytes(&self) -> &[u8] {
        self.values.patch_bytes()
    }

    /// See [`PartialValueParser::release_patches`].
    pub fn release_patches(&mut self) {
        self.values.release_patches();
    }

    pub fn has_spare_patch_capacity(&self) -> bool {
        self.values.has_spare_patch_capacity()
    }
}

fn write_u32(output: &mut Vec<u8>, value: usize) {
    let value = u32::try_from(value).unwrap_or(u32::MAX);
    output.extend_from_slice(&value.to_le_bytes());
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn is_number_byte(byte: u8) -> bool {
    matches!(byte, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E')
}

fn write_i64(output: &mut Vec<u8>, value: i64) {
    if value < 0 {
        output.push(b'-');
    }
    let mut digits = [0; 20];
    let mut remaining = value.unsigned_abs();
    let mut start = digits.len();
    loop {
        start -= 1;
        digits[start] = b'0' + (remaining % 10) as u8;
        remaining /= 10;
        if remaining == 0 {
            break;
        }
    }
    output.extend_from_slice(&digits[start..]);
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The previous whole-prefix scan, kept as an oracle for the
    /// incremental number state.
    fn longest_valid_number_prefix(input: &[u8]) -> Option<&[u8]> {
        let mut index = 0;
        if input.get(index) == Some(&b'-') {
            index += 1;
        }

        match input.get(index) {
            Some(b'0') => index += 1,
            Some(b'1'..=b'9') => {
                index += 1;
                while input.get(index).is_some_and(u8::is_ascii_digit) {
                    index += 1;
                }
            }
            _ => return None,
        }

        let integer_end = index;
        if input.get(index) == Some(&b'.') {
            index += 1;
            let start = index;
            while input.get(index).is_some_and(u8::is_ascii_digit) {
                index += 1;
            }
            if index == start {
                return Some(&input[..integer_end]);
            }
        }

        let mantissa_end = index;
        if matches!(input.get(index), Some(b'e' | b'E')) {
            index += 1;
            if matches!(input.get(index), Some(b'+' | b'-')) {
                index += 1;
            }
            let start = index;
            while input.get(index).is_some_and(u8::is_ascii_digit) {
                index += 1;
            }
            if index == start {
                return Some(&input[..mantissa_end]);
            }
        }

        Some(&input[..index])
    }

    fn number_value(text: &[u8]) -> f64 {
        std::str::from_utf8(text).unwrap().parse().unwrap()
    }

    fn partial_number_text(number: &NumberToken) -> Vec<u8> {
        let mut text = Vec::new();
        number.write_partial_value(&mut text);
        text
    }

    fn assert_number_prefixes(input: &[u8]) {
        let mut number = NumberToken::new(input[0], 0).unwrap();
        for length in 1..=input.len() {
            if length > 1 {
                number.push(input[length - 1], length - 1).unwrap();
            }
            let raw = &input[..length];
            let prefix = longest_valid_number_prefix(raw);
            assert_eq!(
                number.valid_length,
                prefix.map_or(0, <[u8]>::len),
                "prefix {:?}",
                String::from_utf8_lossy(raw)
            );
            assert_eq!(
                number.is_valid(),
                prefix.is_some_and(|prefix| prefix.len() == raw.len())
            );
            if let Some(prefix) = prefix {
                let partial = partial_number_text(&number);
                assert_eq!(
                    number_value(&partial).to_bits(),
                    number_value(prefix).to_bits(),
                    "prefix {:?} as {:?}",
                    String::from_utf8_lossy(prefix),
                    String::from_utf8_lossy(&partial)
                );
            }
        }
    }

    #[test]
    fn incremental_number_state_matches_the_prefix_scan() {
        const BYTES: &[u8] = b"019-+.eE";
        let mut inputs: Vec<Vec<u8>> = b"-019".iter().map(|&byte| vec![byte]).collect();
        while let Some(input) = inputs.pop() {
            assert_number_prefixes(&input);
            if input.len() < 7 {
                inputs.extend(
                    BYTES
                        .iter()
                        .map(|&byte| [input.as_slice(), &[byte]].concat()),
                );
            }
        }
    }

    #[test]
    fn long_number_patches_round_like_the_full_prefix() {
        let midpoint = b"9007199254740993";
        let long = |parts: &[&[u8]]| parts.concat();
        for input in [
            long(&[b"1", &[b'0'; 2000]]),
            long(&[b"-0.", &[b'0'; 2000], b"7e-5"]),
            long(&[b"0.", &[b'1'; 2000], b"e+12"]),
            long(&[b"1", &[b'0'; 900], b"e-900"]),
            long(&[midpoint, &[b'0'; 1200]]),
            long(&[midpoint, &[b'0'; 1200], b"1"]),
            long(&[midpoint, &[b'0'; 784], b"1"]),
            long(&[midpoint, &[b'0'; 785], b"1e-801"]),
            long(&[b"1.7976931348623158", &[b'0'; 1000], b"1e308"]),
            long(&[b"2.4703282292062327", &[b'0'; 1000], b"1e-324"]),
            long(&[b"1e", &[b'0'; 1000], b"9999999999999999999999"]),
            long(&[b"1e-", &[b'9'; 1000]]),
            long(&[b"0.", &[b'0'; 1000], b"e", &[b'9'; 1000]]),
        ] {
            assert_number_prefixes(&input);
        }
    }

    #[test]
    fn partial_number_text_fits_its_reserved_bound() {
        let cat = |parts: &[&[u8]]| parts.concat();
        let zeros = |count: usize| vec![b'0'; count];
        let exponents: [&[u8]; 9] = [
            b"",
            b"e",
            b"e-",
            b"e7",
            b"E+7",
            b"e-7",
            b"e0000000000000000000000001",
            b"e9999999999999999999999999",
            b"e-9999999999999999999999999",
        ];
        for digits in 795..=840 {
            let ones = vec![b'1'; digits];
            let half = digits / 2;
            let mantissas = [
                // Every dropped digit is nonzero, so a rounding digit is added.
                ones.clone(),
                // Only zeros are dropped, so they are trimmed instead.
                cat(&[b"9", &zeros(digits - 1)]),
                cat(&[&ones[..half], b".", &ones[half..]]),
                cat(&[b"0.", &ones]),
                cat(&[b"0.", &zeros(half), &ones[half..]]),
                cat(&[b"0.", &zeros(digits)]),
            ];
            for sign in [&b""[..], b"-"] {
                for mantissa in &mantissas {
                    for exponent in exponents {
                        let input = cat(&[sign, mantissa, exponent]);
                        let mut number = NumberToken::new(input[0], 0).unwrap();
                        for length in 1..=input.len() {
                            if length > 1 {
                                number.push(input[length - 1], length - 1).unwrap();
                            }
                            // Shorter mantissas are covered by smaller `digits`.
                            if length < sign.len() + mantissa.len() {
                                continue;
                            }
                            let written = partial_number_text(&number).len();
                            assert!(
                                written <= number.partial_value_bound(),
                                "{written} bytes written, {} reserved, for {:?}",
                                number.partial_value_bound(),
                                String::from_utf8_lossy(&input[..length])
                            );
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn long_number_patches_stay_bounded_per_chunk() {
        for (head, body, chunk_size) in [
            (b"{\"n\":1".as_slice(), b'0', 16),
            (b"{\"n\":0.", b'1', 16),
            (b"{\"price\":0.", b'0', 3),
            (b"{\"n\":1e", b'0', 16),
        ] {
            let mut input = head.to_vec();
            input.resize(head.len() + 100_000, body);
            let mut parser = PartialValueParser::new();
            let mut patches = 0;
            for chunk in input.chunks(chunk_size) {
                parser.push(chunk).unwrap();
                let length = parser.patch_bytes().len();
                assert!(
                    length <= 1024,
                    "{length} patch bytes after {} input bytes",
                    parser.bytes_seen
                );
                patches += usize::from(length > 0);
            }
            assert!(patches > 1);
        }
    }

    #[test]
    fn bounded_batches_concatenate_to_the_whole_push() {
        let documents: [&[u8]; 7] = [
            br#"{"name":"stream","items":[1,true,null,{"ok":false}],"n":-12.5e+2}"#,
            "{\"k\u{e9}y\":[\"a\\n\\u0041\u{e9}\u{1F680}\",0.125,[[],{}]],\"tail\":\"x".as_bytes(),
            b"[1,22,333,4444,55555,-0,1e400",
            br#"{"a":{"b":{"c":[false,null,true,"deep"]}},"d":"#,
            b"\"unterminated value\\",
            b"123",
            br#"[1,{"a":"ok","b":tx]"#,
        ];
        for document in documents {
            for split in 0..=document.len() {
                let (first, second) = document.split_at(split);
                let mut whole = StructuredJsonParser::new();
                let mut batched = StructuredJsonParser::new();
                for chunk in [first, second] {
                    let expected = whole.push(chunk).map(|_| whole.patch_bytes().to_vec());
                    let mut actual = Vec::new();
                    let mut step = batched.push_bounded(chunk, 1);
                    while let Ok(Some(index)) = step {
                        assert!(!batched.patch_bytes().is_empty());
                        actual.extend_from_slice(batched.patch_bytes());
                        step = batched.resume(chunk, index, 1);
                    }
                    let actual = step.map(|_| {
                        actual.extend_from_slice(batched.patch_bytes());
                        actual
                    });
                    assert_eq!(actual, expected, "{document:?} split at {split}");
                    assert_eq!(batched.state(), whole.state());
                }
            }
        }
    }

    #[test]
    fn accepts_nested_values_one_byte_at_a_time() {
        let input = br#"{"name":"stream","items":[1,true,null,{"ok":false}]}"#;
        let mut parser = StructuredJsonParser::new();
        let mut emitted_patch = false;
        for byte in input {
            parser.push(std::slice::from_ref(byte)).unwrap();
            emitted_patch |= !parser.patch_bytes().is_empty();
        }
        assert!(parser.state().complete);
        assert!(emitted_patch);
    }

    #[test]
    fn emits_utf16_for_keys_and_values_across_utf8_boundaries() {
        let mut parser = StructuredJsonParser::new();
        // No shared segments, then one key segment with the UTF-16 units for "aé".
        let first: &[u8] = &[0, 0, 1, 0, 0, 2, 0, 0, 0, 97, 0, 233, 0];
        // The same path again, fully shared with the previous one.
        let path: &[u8] = &[1, 0, 1, 0];

        parser.push(b"{\"a\xc3").unwrap();
        assert_eq!(parser.patch_bytes(), &[PATCH_SET_OBJECT, 0, 0, 0, 0]);

        parser.push(b"\xa9\":\"x\xf0\x9f").unwrap();
        assert_eq!(
            parser.patch_bytes(),
            [
                &[PATCH_SET_STRING][..],
                first,
                &[PATCH_APPEND_STRING],
                path,
                &[1, 0, 0, 0, 120, 0],
            ]
            .concat()
        );

        parser.push(b"\xa6").unwrap();
        assert!(parser.patch_bytes().is_empty());

        parser.push(b"\x80\xc3\xa9").unwrap();
        assert_eq!(
            parser.patch_bytes(),
            [
                &[PATCH_APPEND_STRING][..],
                path,
                &[3, 0, 0, 0, 0x3e, 0xd8, 0x80, 0xdd, 233, 0],
            ]
            .concat()
        );

        parser.push(b"\\nZ\"}").unwrap();
        assert_eq!(
            parser.patch_bytes(),
            [
                &[PATCH_APPEND_STRING][..],
                path,
                &[2, 0, 0, 0, 10, 0, 90, 0, PATCH_COMPLETE],
                path,
                &[PATCH_COMPLETE, 0, 0, 0, 0],
            ]
            .concat()
        );
        assert!(parser.finish().unwrap().complete);
    }

    #[test]
    fn rejects_invalid_utf8_in_keys_and_values_at_every_split() {
        for prefix in [b"{\"ok".as_slice(), b"[\"ok"] {
            for invalid in [
                b"\xff\"".as_slice(),
                b"\xc0\xaf\"",
                b"\xf0\x28\x8c\xbc\"",
                b"\xc3\"",
                b"\xf0\x9f\\n",
            ] {
                let input = [prefix, invalid].concat();
                for split in 0..=input.len() {
                    let mut parser = StructuredJsonParser::new();
                    let result = parser
                        .push(&input[..split])
                        .and_then(|_| parser.push(&input[split..]));
                    assert!(
                        matches!(result, Err(StreamError::InvalidJson { .. })),
                        "input {input:?}, split {split}: {result:?}"
                    );
                }
            }
        }
    }

    /// Pushes `input` in two parts with `push`, and again with `push_bounded`
    /// one patch at a time, and returns both results.
    fn push_split(input: &[u8], split: usize, max_depth: usize) -> [Result<(), StreamError>; 2] {
        let (first, second) = input.split_at(split);
        let mut whole = StructuredJsonParser::with_limits(max_depth, crate::DEFAULT_MAX_BYTES);
        let pushed = whole
            .push(first)
            .and_then(|_| whole.push(second))
            .map(|_| ());
        let mut batched = StructuredJsonParser::with_limits(max_depth, crate::DEFAULT_MAX_BYTES);
        let bounded = [first, second].into_iter().try_for_each(|chunk| {
            let mut next = batched.push_bounded(chunk, 1)?;
            while let Some(index) = next {
                next = batched.resume(chunk, index, 1)?;
            }
            Ok(())
        });
        [pushed, bounded]
    }

    #[test]
    fn reports_the_first_invalid_byte_however_the_input_is_split() {
        let cases: [(&[u8], usize, StreamError); 9] = [
            (b"\\}", 128, StreamError::InvalidJson { offset: 0 }),
            (b"\x01]", 128, StreamError::InvalidJson { offset: 0 }),
            (b"6\"\"}", 128, StreamError::TrailingData { offset: 1 }),
            (br#"{"a":1x}}"#, 128, StreamError::InvalidJson { offset: 6 }),
            (b"[x,[[[", 3, StreamError::InvalidJson { offset: 1 }),
            (
                b"[[[[x",
                3,
                StreamError::MaxDepthExceeded {
                    offset: 3,
                    limit: 3,
                },
            ),
            (b"1 }", 128, StreamError::TrailingData { offset: 2 }),
            (b"1-2 }", 128, StreamError::InvalidJson { offset: 3 }),
            (
                br#"{"x"]"#,
                128,
                StreamError::MismatchedClosing {
                    offset: 4,
                    byte: b']',
                },
            ),
        ];
        for (input, max_depth, expected) in cases {
            for split in 0..=input.len() {
                assert_eq!(
                    push_split(input, split, max_depth),
                    [Err(expected.clone()), Err(expected.clone())],
                    "{input:?} split at {split}"
                );
            }
        }
    }

    #[test]
    fn a_long_whole_push_reports_its_first_invalid_byte() {
        let value = "a".repeat(3 * RETAINED_PATCH_BYTES);
        let input = format!(r#"[{{"a":"{value}"}},"{value}",x]]"#);
        let invalid = input.len() - 3;
        for split in [input.len(), invalid, invalid + 1, input.len() / 2] {
            assert_eq!(
                push_split(input.as_bytes(), split, 128),
                [
                    Err(StreamError::InvalidJson { offset: invalid }),
                    Err(StreamError::InvalidJson { offset: invalid }),
                ],
                "split at {split}"
            );
        }
    }

    #[test]
    fn writes_each_key_once_however_many_patches_share_it() {
        let key = "k".repeat(1000);
        let input = format!(r#"{{"{key}":[0,0,0,[[1]]]}}"#);
        let mut parser = StructuredJsonParser::new();
        parser.push(input.as_bytes()).unwrap();
        let encoded: Vec<u8> = key.encode_utf16().flat_map(u16::to_le_bytes).collect();
        let output = parser.patch_bytes();
        let copies = output
            .windows(encoded.len())
            .filter(|window| *window == encoded.as_slice())
            .count();
        assert_eq!(copies, 1);
        assert!(output.len() < encoded.len() + 256, "{} bytes", output.len());
    }

    #[test]
    fn rejects_trailing_commas() {
        let mut parser = StructuredJsonParser::new();
        assert!(matches!(
            parser.push(br#"{"value":1,}"#),
            Err(StreamError::InvalidJson { .. })
        ));
    }

    #[test]
    fn validates_numbers_on_finish() {
        let mut valid = StructuredJsonParser::new();
        valid.push(b"-12.5e+2").unwrap();
        valid.finish().unwrap();

        let mut invalid = StructuredJsonParser::new();
        invalid.push(b"1.").unwrap();
        assert!(matches!(
            invalid.finish(),
            Err(StreamError::InvalidJson { .. })
        ));
    }

    #[test]
    fn emits_completion_for_literal_values() {
        let mut parser = PartialValueParser::new();
        parser.push(b"t").unwrap();
        assert_eq!(
            parser.patch_bytes(),
            &[PATCH_SET_TRUE, 0, 0, 0, 0, PATCH_COMPLETE, 0, 0, 0, 0]
        );
    }

    fn open_string(parser: &StructuredJsonParser) -> &StringToken {
        let Token::String(string) = &parser.values.token else {
            panic!("expected an open string, found {:?}", parser.values.token);
        };
        string
    }

    #[test]
    fn a_long_string_keeps_no_buffers_once_its_patch_is_read() {
        // Each chunk of string text is copied as UTF-8, decoded to UTF-16, and
        // written as one UTF-16 patch, about 5 bytes held per input byte. An
        // unfinished stream may never push again, so none of it may stay.
        let text = vec![b'x'; 1 << 20];
        for prefix in [b"{\"value\":\"".as_slice(), b"[\"\\n"] {
            let mut parser = StructuredJsonParser::new();
            parser.push(prefix).unwrap();
            parser.push(&text).unwrap();
            assert!(parser.patch_bytes().len() > 2 << 20);
            let string = open_string(&parser);
            assert!(string.raw_utf8.capacity() <= RETAINED_SCRATCH_BYTES);
            assert!(string.delta.capacity() * 2 <= RETAINED_SCRATCH_BYTES);
            assert!(parser.has_spare_patch_capacity());
            parser.release_patches();
            assert!(parser.patch_bytes().is_empty());
            assert!(!parser.has_spare_patch_capacity());
            assert!(parser.values.output.capacity() <= RETAINED_PATCH_BYTES);

            parser.push(b"y\"").unwrap();
            assert!(!parser.has_spare_patch_capacity());
        }

        // A chunk that ends inside a character keeps its first bytes for the
        // next chunk, but not the buffer they were copied into.
        let mut parser = StructuredJsonParser::new();
        parser.push(b"\"").unwrap();
        parser.push(&[text.as_slice(), b"\xc3"].concat()).unwrap();
        let string = open_string(&parser);
        assert_eq!(string.raw_utf8, b"\xc3");
        assert!(string.raw_utf8.capacity() <= RETAINED_SCRATCH_BYTES);
        parser.push(b"\xa9\"").unwrap();
        assert!(parser.finish().unwrap().complete);
    }

    #[test]
    fn a_long_key_keeps_only_its_text() {
        let mut parser = StructuredJsonParser::new();
        parser.push(b"{\"").unwrap();
        let key = vec![b'k'; 400_000];
        for _ in 0..3 {
            parser.push(&key).unwrap();
            // The open key's UTF-16 text is needed for every path below it.
            let string = open_string(&parser);
            assert!(string.raw_utf8.capacity() <= RETAINED_SCRATCH_BYTES);
        }
        parser.push(b"\":").unwrap();
        let Some(Frame::Object { key: Some(key), .. }) = parser.values.stack.last() else {
            panic!("expected an object with a key");
        };
        assert_eq!(key.len(), 1_200_000);
        assert_eq!(key.capacity(), key.len());
    }

    /// Fails allocations on the current thread once a byte budget is spent, as
    /// Wasm memory runs out when every parser in an instance shares it. An
    /// allocation that cannot fail aborts the test process, as it traps Wasm.
    mod budget {
        use std::alloc::{GlobalAlloc, Layout, System};
        use std::cell::Cell;

        pub struct BudgetAllocator;

        thread_local! {
            /// Bytes the current thread may still allocate, or `None` for no limit.
            static REMAINING: Cell<Option<usize>> = const { Cell::new(None) };
        }

        fn take(size: usize) -> bool {
            REMAINING
                .try_with(|remaining| match remaining.get() {
                    Some(left) if size > left => false,
                    Some(left) => {
                        remaining.set(Some(left - size));
                        true
                    }
                    None => true,
                })
                .unwrap_or(true)
        }

        fn give(size: usize) {
            let _ = REMAINING.try_with(|remaining| {
                if let Some(left) = remaining.get() {
                    remaining.set(Some(left.saturating_add(size)));
                }
            });
        }

        // SAFETY: every method either refuses with a null pointer, which
        // `GlobalAlloc` allows, or forwards the caller's arguments to `System`.
        unsafe impl GlobalAlloc for BudgetAllocator {
            unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
                if !take(layout.size()) {
                    return std::ptr::null_mut();
                }
                // SAFETY: the caller upholds `GlobalAlloc::alloc`'s contract for `layout`.
                unsafe { System.alloc(layout) }
            }

            unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
                give(layout.size());
                // SAFETY: every allocation was made by `System`, and the caller
                // passes the layout it was made with.
                unsafe { System.dealloc(pointer, layout) }
            }

            unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
                let growth = size.saturating_sub(layout.size());
                if !take(growth) {
                    return std::ptr::null_mut();
                }
                // SAFETY: every allocation was made by `System`, and the caller
                // upholds `GlobalAlloc::realloc`'s contract for these arguments.
                let moved = unsafe { System.realloc(pointer, layout, size) };
                if moved.is_null() {
                    give(growth);
                } else {
                    give(layout.size().saturating_sub(size));
                }
                moved
            }
        }

        struct Unlimit;

        impl Drop for Unlimit {
            fn drop(&mut self) {
                let _ = REMAINING.try_with(|remaining| remaining.set(None));
            }
        }

        /// Runs `call` with `bytes` of allocations allowed on this thread.
        pub fn with_budget<R>(bytes: usize, call: impl FnOnce() -> R) -> R {
            REMAINING.with(|remaining| remaining.set(Some(bytes)));
            let _unlimit = Unlimit;
            call()
        }
    }

    #[global_allocator]
    static ALLOCATOR: budget::BudgetAllocator = budget::BudgetAllocator;

    #[test]
    fn running_out_of_memory_fails_the_parser_instead_of_aborting() {
        // Each document grows a different buffer with its length: string text
        // and escapes, an open key, a number, nesting, and many small patches.
        let long = "x".repeat(1024);
        let items = (0..200).map(|i| i.to_string()).collect::<Vec<_>>();
        let documents = [
            format!(r#"{{"text":"{long}","n":1}}"#),
            format!(r#"{{"{long}":[true,null,false,"{long}"]}}"#),
            format!(r#"["{}\u00e9\ud83d\ude80é🚀"]"#, "\\n".repeat(256)),
            format!("[1{}.5e3,-0]", "2".repeat(1024)),
            format!("{}0{}", "[{\"a\":".repeat(64), "}]".repeat(64)),
            format!("[{}]", items.join(",")),
        ];
        for document in &documents {
            let bytes = document.as_bytes();
            for chunk_size in [bytes.len(), 61, 7] {
                let mut budget = 0;
                loop {
                    let mut parser = StructuredJsonParser::new();
                    let result = budget::with_budget(budget, || {
                        for chunk in bytes.chunks(chunk_size) {
                            parser.push(chunk)?;
                            parser.release_patches();
                        }
                        parser.finish()
                    });
                    match result {
                        Ok(state) => {
                            assert!(state.complete);
                            break;
                        }
                        Err(StreamError::OutOfMemory { offset }) => {
                            assert!(offset <= bytes.len(), "offset {offset} in {document}");
                        }
                        Err(error) => panic!("{error:?} with {budget} bytes for {document}"),
                    }
                    budget += 32;
                }
                assert!(budget > 0, "{document} parsed without allocating");
            }
        }
    }
}
