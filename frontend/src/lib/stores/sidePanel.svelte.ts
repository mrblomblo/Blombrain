export type SidePanelView = "artifact" | "subagents";

class SidePanelStore {
  isOpen = $state(false);
  isExpanded = $state(false);
  forceExpanded = $state(false);
  effectiveExpanded = $derived(this.isExpanded || this.forceExpanded);
  activeView = $state<SidePanelView>("artifact");

  openArtifactView() {
    this.activeView = "artifact";
    this.isOpen = true;
  }

  openSubagentsView() {
    this.activeView = "subagents";
    this.isOpen = true;
  }

  setView(view: SidePanelView) {
    this.activeView = view;
    this.isOpen = true;
  }

  toggleExpand() {
    this.isExpanded = !this.isExpanded;
  }

  close() {
    this.isOpen = false;
    this.isExpanded = false;
  }

  resetForConversationSwitch() {
    this.isOpen = false;
    this.isExpanded = false;
    this.activeView = "artifact";
  }
}

export const sidePanelStore = new SidePanelStore();
