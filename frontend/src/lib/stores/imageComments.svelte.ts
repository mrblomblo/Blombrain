import {
  formatBatchedImageCommentsMessage,
  type ImageRegionComment,
} from "../utils/imageCommentsFormat";

export { formatBatchedImageCommentsMessage, type ImageRegionComment };

class ImageCommentsStore {
  comments = $state<ImageRegionComment[]>([]);

  addComment(
    input: Omit<ImageRegionComment, "id" | "createdAt">,
  ): ImageRegionComment {
    const created: ImageRegionComment = {
      ...input,
      id:
        typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
          ? crypto.randomUUID()
          : `imgc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      createdAt: Date.now(),
    };
    this.comments = [...this.comments, created];
    return created;
  }

  updateComment(id: string, text: string) {
    const trimmed = text.trim();
    if (!trimmed) {
      this.removeComment(id);
      return;
    }
    this.comments = this.comments.map((c) =>
      c.id === id ? { ...c, text: trimmed } : c,
    );
  }

  removeComment(id: string) {
    this.comments = this.comments.filter((c) => c.id !== id);
  }

  clearConversation(conversationKey: string) {
    this.comments = this.comments.filter((c) => c.conversationKey !== conversationKey);
  }

  forConversation(conversationKey: string): ImageRegionComment[] {
    return this.comments.filter((c) => c.conversationKey === conversationKey);
  }

  forImage(conversationKey: string, imageKey: string): ImageRegionComment[] {
    return this.comments.filter(
      (c) => c.conversationKey === conversationKey && c.imageKey === imageKey,
    );
  }

  buildMessage(conversationKey: string): string {
    return formatBatchedImageCommentsMessage(this.forConversation(conversationKey));
  }
}

export const imageCommentsStore = new ImageCommentsStore();
