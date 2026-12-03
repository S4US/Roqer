import type { PlannerContext, SteerNote } from "./run-engine";

/**
 * The notes queued for the model, each with its pictures. An engine without
 * `takeNotes` queues no pictures, so its notes are their words alone.
 */
export function takeNotes(context: PlannerContext, options?: { confirmLater?: boolean }): SteerNote[] {
  return context.takeNotes?.(options) ??
    context.takeSteers(options).map((text): SteerNote => ({ text, images: [] }));
}

/** A note's words as the model is given them, with what Roqer read from its files after them. */
export function noteText(note: SteerNote, relay: (text: string) => string): string {
  return note.context === undefined ? relay(note.text) : `${relay(note.text)}\n\n${note.context}`;
}

/** How many pictures came with these notes, as the end of a status line: "", " with a picture", " with 3 pictures". */
export function withPictures(notes: readonly SteerNote[]): string {
  const pictures = notes.reduce((total, note) => total + note.images.length, 0);
  return pictures === 0 ? "" : ` with ${pictures === 1 ? "a picture" : `${pictures} pictures`}`;
}
