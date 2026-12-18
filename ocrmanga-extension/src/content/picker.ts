import { startPicker } from "./single-image";

// Chrome's isolated world keeps this handle private from the reader website.
// Reopening the picker replaces any previous overlay, including after a rebuild.
const context = globalThis as typeof globalThis & { closeOcrMangaPicker?: () => void };
context.closeOcrMangaPicker?.();
context.closeOcrMangaPicker = startPicker();
