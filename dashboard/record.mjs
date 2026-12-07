import { recordPage } from "./record-page.mjs";

await recordPage("product.html", {
  screenshot: "streamfold-product-benchmark.png",
  video: "streamfold-benchmark.webm",
});
