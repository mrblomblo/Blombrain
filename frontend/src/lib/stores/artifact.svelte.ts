import { settingsStore } from "./settings.svelte";
import { sidePanelStore } from "./sidePanel.svelte";
import { artifactRawUrl, fetchArtifactContent, fetchArtifacts, deleteArtifact } from "../api";
import type { ArtifactInfo, ArtifactMediaKind } from "../types";
import { detectClientMediaFile } from "../utils/mediaTypes";

export interface ArtifactData {
  id: string;
  filename?: string;
  conversationId?: string;
  code: string;
  language: string;
  title: string;
  mediaKind?: ArtifactMediaKind | null;
  mimeType?: string | null;
  rawUrl?: string | null;
}

class ArtifactStore {
  get isOpen() {
    return sidePanelStore.isOpen && sidePanelStore.activeView === "artifact";
  }
  set isOpen(value: boolean) {
    if (value) {
      sidePanelStore.openArtifactView();
    } else if (sidePanelStore.activeView === "artifact") {
      sidePanelStore.close();
    }
  }
  get isExpanded() {
    return sidePanelStore.isExpanded;
  }
  set isExpanded(value: boolean) {
    sidePanelStore.isExpanded = value;
  }
  get forceExpanded() {
    return sidePanelStore.forceExpanded;
  }
  set forceExpanded(value: boolean) {
    sidePanelStore.forceExpanded = value;
  }
  get effectiveExpanded() {
    return sidePanelStore.effectiveExpanded;
  }
  activeId = $state<string | null>(null);
  artifactId = $state<string | null>(null);
  filename = $state<string | null>(null);
  conversationId = $state<string | null>(null);
  code = $state("");
  language = $state("html");
  title = $state("Artifact");
  mediaKind = $state<ArtifactMediaKind | null>(null);
  mimeType = $state<string | null>(null);
  rawUrl = $state<string | null>(null);
  mediaRevision = $state(0);
  userClosedIds = $state(new Set<string>());
  networkAccess = $state(false);
  generatingArtifactId = $state<string | null>(null);
  conversationArtifacts = $state<ArtifactInfo[]>([]);
  private convLoadSeq = 0;
  private artifactLoadSeq = 0;
  private removeSeq = 0;

  async loadConversationArtifacts(conversationId: string | null) {
    const seq = ++this.convLoadSeq;
    if (conversationId !== this.conversationId) {
      this.activeId = null;
      this.artifactId = null;
      this.filename = null;
      this.conversationId = conversationId;
      this.code = "";
      this.mediaKind = null;
      this.mimeType = null;
      this.rawUrl = null;
      this.generatingArtifactId = null;
      this.artifactLoadSeq++;
    }
    if (!conversationId) {
      this.conversationArtifacts = [];
      return;
    }
    try {
      const artifacts = await fetchArtifacts(conversationId);
      if (seq !== this.convLoadSeq || this.conversationId !== conversationId) return;
      this.conversationArtifacts = artifacts;
    } catch (err) {
      if (seq !== this.convLoadSeq || this.conversationId !== conversationId) return;
      console.error("Failed to load conversation artifacts:", err);
    }
  }

  async removeArtifact(artifactId: string) {
    const convIdAtStart = this.conversationId;
    const convSeqAtStart = this.convLoadSeq;
    const seq = ++this.removeSeq;
    try {
      await deleteArtifact(artifactId);
      if (this.conversationId !== convIdAtStart || this.convLoadSeq !== convSeqAtStart) {
        return;
      }
      this.conversationArtifacts = this.conversationArtifacts.filter((a) => a.id !== artifactId);
      if (this.activeId === artifactId || this.artifactId === artifactId) {
        this.artifactLoadSeq++;
        if (seq !== this.removeSeq) {
          if (this.conversationArtifacts.length === 0) {
            this.close();
            this.activeId = null;
            this.artifactId = null;
          }
          return;
        }
        if (this.conversationArtifacts.length > 0) {
          const next = this.conversationArtifacts[0];
          await this.loadArtifact(
            next.id,
            next.conversationId,
            next.filename,
            next.title,
            next.language,
          );
        } else {
          this.close();
          this.activeId = null;
          this.artifactId = null;
        }
      }
    } catch (err) {
      if (this.conversationId !== convIdAtStart || this.convLoadSeq !== convSeqAtStart) {
        return;
      }
      console.error("Failed to delete artifact:", err);
    }
  }

  openArtifact(data: ArtifactData, isGenerating: boolean = false) {
    this.artifactLoadSeq++;
    if (data.id) {
      this.userClosedIds.delete(data.id);
    }
    if (this.activeId !== data.id || !this.isOpen) {
      this.networkAccess = settingsStore.artifactNetworkEnabled;
    }
    const detected =
      data.mediaKind !== undefined
        ? data.mediaKind
          ? { kind: data.mediaKind, mimeType: data.mimeType ?? "" }
          : null
        : detectClientMediaFile(data.filename || data.language);
    this.activeId = data.id;
    this.artifactId = data.id;
    this.filename = data.filename ?? null;
    this.conversationId = data.conversationId ?? null;
    this.code = detected ? "" : data.code;
    this.language = data.language;
    this.title = data.title;
    this.mediaKind = detected?.kind ?? null;
    this.mimeType = detected?.mimeType ?? data.mimeType ?? null;
    this.rawUrl = data.rawUrl ?? (detected && data.id && !data.id.startsWith("workspace:") ? artifactRawUrl(data.id, ++this.mediaRevision) : null);
    this.isOpen = true;
    if (isGenerating && data.id) {
      this.generatingArtifactId = data.id;
    } else if (!isGenerating && this.generatingArtifactId === data.id) {
      this.generatingArtifactId = null;
    }
  }

  async loadArtifact(artifactId: string, conversationId: string, filename: string, title: string, language: string) {
    const seq = ++this.artifactLoadSeq;
    this.userClosedIds.delete(artifactId);
    if (this.activeId !== artifactId || !this.isOpen) {
      this.networkAccess = settingsStore.artifactNetworkEnabled;
    }
    const detected = detectClientMediaFile(filename || language);
    this.activeId = artifactId;
    this.artifactId = artifactId;
    this.conversationId = conversationId;
    this.filename = filename;
    this.title = title;
    this.language = language;
    this.mediaKind = detected?.kind ?? null;
    this.mimeType = detected?.mimeType ?? null;
    this.isOpen = true;

    if (detected) {
      this.code = "";
      this.rawUrl = artifactRawUrl(artifactId, ++this.mediaRevision);
      return;
    }

    this.rawUrl = null;
    try {
      const content = await fetchArtifactContent(artifactId);
      if (seq !== this.artifactLoadSeq || this.activeId !== artifactId) return;
      this.code = content;
    } catch (err) {
      if (seq !== this.artifactLoadSeq || this.activeId !== artifactId) return;
      console.error("Failed to load artifact content:", err);
    }
  }

  async refreshArtifactContent(artifactId: string) {
    if (this.artifactId === artifactId || this.activeId === artifactId) {
      if (this.mediaKind) {
        this.rawUrl = artifactRawUrl(artifactId, ++this.mediaRevision);
        return;
      }
      const seq = ++this.artifactLoadSeq;
      try {
        const content = await fetchArtifactContent(artifactId);
        if (
          seq !== this.artifactLoadSeq ||
          (this.artifactId !== artifactId && this.activeId !== artifactId)
        ) {
          return;
        }
        this.code = content;
      } catch (err) {
        if (
          seq !== this.artifactLoadSeq ||
          (this.artifactId !== artifactId && this.activeId !== artifactId)
        ) {
          return;
        }
        console.error("Failed to refresh artifact content:", err);
      }
    }
  }

  updateCode(id: string, code: string, language: string, isGenerating: boolean = false) {
    if (isGenerating) {
      this.generatingArtifactId = id;
    } else if (this.generatingArtifactId === id) {
      this.generatingArtifactId = null;
    }

    if (this.activeId === id) {
      this.code = code;
      this.language = language;
    }
  }

  toggleExpand() {
    sidePanelStore.toggleExpand();
  }

  close() {
    if (this.activeId) {
      this.userClosedIds.add(this.activeId);
    }
    sidePanelStore.close();
  }

  resetUserClosed() {
    this.userClosedIds.clear();
  }
}

export const artifactStore = new ArtifactStore();
