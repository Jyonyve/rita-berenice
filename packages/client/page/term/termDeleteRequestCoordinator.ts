export type RequestKind = 'preview' | 'apply';

/**
 * Generation fences used by the dialog's asynchronous requests.  This is deliberately DOM-free so the
 * Node test runner can exercise the race cases that matter without pretending to render MUI.
 */
export class TermDeleteRequestCoordinator {
  isApplying = false;
  private generation = 0;
  private latestApply = 0;
  private mounted = true;
  private terminal = false;

  begin(kind: RequestKind): number {
    if (!this.mounted || this.terminal) return 0;
    const id = ++this.generation;
    if (kind === 'apply') this.latestApply = id;
    return id;
  }

  current(kind: RequestKind, id: number): boolean {
    return this.mounted && !this.terminal && id === this.generation && (kind === 'preview' || id === this.latestApply);
  }

  applyCurrent(id: number): boolean {
    return this.mounted && !this.terminal && id > 0 && id === this.latestApply;
  }

  /** Permanently settles this mounted dialog after a successful destructive apply. */
  completeApply(id: number): boolean {
    if (!this.applyCurrent(id)) return false;
    this.terminal = true;
    this.generation += 1;
    return true;
  }

  invalidate(): void {
    this.generation += 1;
  }

  /** React StrictMode replays effect setup with the same ref after running cleanup. */
  mount(): void {
    if (!this.terminal) this.mounted = true;
  }

  unmount(): void {
    this.mounted = false;
    this.generation += 1;
  }
}
