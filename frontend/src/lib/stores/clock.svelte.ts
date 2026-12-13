class ClockStore {
  now = $state(Date.now());
  private refCount = 0;
  private timer: ReturnType<typeof setInterval> | null = null;

  retain(): () => void {
    this.refCount += 1;
    if (this.refCount === 1) {
      this.now = Date.now();
      if (typeof window !== "undefined" && this.timer === null) {
        this.timer = setInterval(() => {
          this.now = Date.now();
        }, 10_000);
      }
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0 && this.timer !== null) {
        clearInterval(this.timer);
        this.timer = null;
      }
    };
  }
}

export const clockStore = new ClockStore();
