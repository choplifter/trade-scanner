/** A text with its ▲ and ▼ in the up and down colours. */
export function Arrows({ text }: { text: string }) {
  return text.split(/([▲▼])/).map((part, i) =>
    part === "▲" || part === "▼" ? (
      <span key={i} className={part === "▲" ? "delta-up" : "delta-down"}>
        {part}
      </span>
    ) : (
      part
    ),
  );
}
