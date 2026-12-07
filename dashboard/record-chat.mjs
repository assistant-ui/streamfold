import { recordPage } from "./record-page.mjs";

await recordPage("chat.html", {
  screenshot: "streamfold-chat-benchmark.png",
  video: "streamfold-chat-benchmark.webm",
});
