import { createForkEditEnvironmentAtoms } from "@t3tools/client-runtime/state/fork-edit";
import type { TurnItemId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";

export const forkEditEnvironment = createForkEditEnvironmentAtoms(connectionAtomRuntime);

export interface EditAsForkDialogRequest {
  readonly id: number;
  readonly threadRef: ScopedThreadRef;
  readonly focusItemId?: TurnItemId;
}

export const editAsForkDialogAtom = Atom.make<EditAsForkDialogRequest | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("fork:edit-as-fork-dialog"),
);

let nextDialogId = 0;

export function openEditAsForkDialog(
  threadRef: ScopedThreadRef,
  options?: { readonly focusItemId?: TurnItemId },
): void {
  appAtomRegistry.set(editAsForkDialogAtom, {
    id: ++nextDialogId,
    threadRef,
    ...(options?.focusItemId === undefined ? {} : { focusItemId: options.focusItemId }),
  });
}

export function closeEditAsForkDialog(request: EditAsForkDialogRequest): void {
  if (appAtomRegistry.get(editAsForkDialogAtom) === request) {
    appAtomRegistry.set(editAsForkDialogAtom, null);
  }
}
