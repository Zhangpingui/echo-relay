type Choice = "latest" | "local";

export function hasDraftConflict(saved: string, local?: { sourceDraft: string; text: string }) {
  return !!local && local.sourceDraft !== saved && local.text.trim() !== saved.trim();
}

export function resolveDraftChoice<T extends { sourceDraft: string }>(
  edits: Record<string, T>, id: string, saved: string, choice: Choice,
) {
  if (!edits[id]) return edits;
  const next = { ...edits };
  // Drop the entire old edit, including its polish tag and custom instruction.
  if (choice === "latest") delete next[id];
  else next[id] = { ...edits[id], sourceDraft: saved };
  return next;
}

export function DraftConflict({ latest, onChoose }: {
  latest: string;
  onChoose: (choice: Choice) => void;
}) {
  return (
    <div role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
      草稿已更新，请核对新稿和编辑框中的改稿。
      <p className="my-1 max-h-24 select-text overflow-y-auto whitespace-pre-wrap break-words">{latest}</p>
      <div className="flex gap-4 font-medium">
        <button type="button" className="underline" onClick={() => onChoose("latest")}>采用新稿</button>
        <button type="button" className="underline" onClick={() => onChoose("local")}>保留改稿</button>
      </div>
    </div>
  );
}
