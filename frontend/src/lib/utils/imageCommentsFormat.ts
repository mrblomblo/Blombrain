export interface ImageRegionComment {
  id: string;
  conversationKey: string;
  imageKey: string;
  filename: string;
  title: string;
  naturalWidth: number;
  naturalHeight: number;
  /** Normalized 0..1 region coordinates */
  x: number;
  y: number;
  w: number;
  h: number;
  /** Exact pixel region coordinates */
  pxX: number;
  pxY: number;
  pxW: number;
  pxH: number;
  /** True when user clicked a point instead of dragging a box */
  isPoint: boolean;
  text: string;
  createdAt: number;
}

export function formatBatchedImageCommentsMessage(
  comments: ImageRegionComment[],
): string {
  if (comments.length === 0) return "";

  // Preserve image encounter order while grouping comments by imageKey
  const groups: Array<{
    imageKey: string;
    filename: string;
    naturalWidth: number;
    naturalHeight: number;
    items: ImageRegionComment[];
  }> = [];
  const byKey = new Map<string, (typeof groups)[number]>();

  for (const c of comments) {
    let group = byKey.get(c.imageKey);
    if (!group) {
      group = {
        imageKey: c.imageKey,
        filename: c.filename || c.title || "image",
        naturalWidth: c.naturalWidth,
        naturalHeight: c.naturalHeight,
        items: [],
      };
      byKey.set(c.imageKey, group);
      groups.push(group);
    }
    group.items.push(c);
  }

  const lines: string[] = [
    comments.length === 1
      ? "Please address the following image comment:"
      : `Please address the following ${comments.length} image comments:`,
  ];

  for (const group of groups) {
    const dims =
      group.naturalWidth > 0 && group.naturalHeight > 0
        ? ` (${group.naturalWidth}x${group.naturalHeight} px)`
        : "";
    lines.push("", `### \`${group.filename}\`${dims}`);
    group.items.forEach((item, idx) => {
      const pctX1 = Math.round(item.x * 100);
      const pctY1 = Math.round(item.y * 100);
      if (item.isPoint) {
        lines.push(
          `${idx + 1}. **Point (x: ${item.pxX}, y: ${item.pxY} px | ${pctX1}%, ${pctY1}%)**: ${item.text.trim()}`,
        );
      } else {
        const pxX2 = item.pxX + item.pxW;
        const pxY2 = item.pxY + item.pxH;
        const pctX2 = Math.round((item.x + item.w) * 100);
        const pctY2 = Math.round((item.y + item.h) * 100);
        lines.push(
          `${idx + 1}. **Region (x: ${item.pxX}..${pxX2}, y: ${item.pxY}..${pxY2} px | ${pctX1}%..${pctX2}%, ${pctY1}%..${pctY2}%)**: ${item.text.trim()}`,
        );
      }
    });
  }

  return lines.join("\n");
}
