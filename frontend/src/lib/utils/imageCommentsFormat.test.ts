import test from "node:test";
import assert from "node:assert/strict";
import {
  formatBatchedImageCommentsMessage,
  type ImageRegionComment,
} from "./imageCommentsFormat.ts";

test("formatBatchedImageCommentsMessage groups comments across multiple images in one message", () => {
  const comments: ImageRegionComment[] = [
    {
      id: "1",
      conversationKey: "c1",
      imageKey: "workspace:assets/hero.png",
      filename: "assets/hero.png",
      title: "hero.png",
      naturalWidth: 1000,
      naturalHeight: 500,
      x: 0.1,
      y: 0.2,
      w: 0.3,
      h: 0.4,
      pxX: 100,
      pxY: 100,
      pxW: 300,
      pxH: 200,
      isPoint: false,
      text: "Align the header button to the grid",
      createdAt: 1,
    },
    {
      id: "2",
      conversationKey: "c1",
      imageKey: "workspace:assets/footer.png",
      filename: "assets/footer.png",
      title: "footer.png",
      naturalWidth: 800,
      naturalHeight: 200,
      x: 0.5,
      y: 0.5,
      w: 0,
      h: 0,
      pxX: 400,
      pxY: 100,
      pxW: 0,
      pxH: 0,
      isPoint: true,
      text: "Fix typo in copyright year",
      createdAt: 2,
    },
    {
      id: "3",
      conversationKey: "c1",
      imageKey: "workspace:assets/hero.png",
      filename: "assets/hero.png",
      title: "hero.png",
      naturalWidth: 1000,
      naturalHeight: 500,
      x: 0.7,
      y: 0.1,
      w: 0.2,
      h: 0.2,
      pxX: 700,
      pxY: 50,
      pxW: 200,
      pxH: 100,
      isPoint: false,
      text: "Increase contrast here",
      createdAt: 3,
    },
  ];

  const out = formatBatchedImageCommentsMessage(comments);
  assert.match(out, /Please address the following 3 image comments:/);
  assert.match(out, /### `assets\/hero\.png` \(1000x500 px\)/);
  assert.match(out, /1\. \*\*Region \(x: 100\.\.400, y: 100\.\.300 px \| 10%\.\.40%, 20%\.\.60%\)\*\*: Align the header button to the grid/);
  assert.match(out, /2\. \*\*Region \(x: 700\.\.900, y: 50\.\.150 px \| 70%\.\.90%, 10%\.\.30%\)\*\*: Increase contrast here/);
  assert.match(out, /### `assets\/footer\.png` \(800x200 px\)/);
  assert.match(out, /1\. \*\*Point \(x: 400, y: 100 px \| 50%, 50%\)\*\*: Fix typo in copyright year/);
});

test("formatBatchedImageCommentsMessage returns empty string for empty input", () => {
  assert.equal(formatBatchedImageCommentsMessage([]), "");
});
