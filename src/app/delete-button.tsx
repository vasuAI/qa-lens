"use client";

/** Deletes after the user types the name back, so a stray click cannot remove a project. */
export function DeleteButton({
  action,
  field,
  id,
  name,
  what,
}: {
  action: (fd: FormData) => Promise<void>;
  field: string;
  id: string;
  name: string;
  what: "project" | "module";
}) {
  return (
    <form
      action={action}
      onSubmit={(e) => {
        const typed = window.prompt(
          `Delete the ${what} "${name}"?\n\nThis removes ${what === "project" ? "all its modules, " : ""}test cases, runs, issues, screenshots and uploaded builds. It cannot be undone.\n\nType the ${what} name to confirm:`,
        );
        if (typed?.trim() !== name.trim()) {
          e.preventDefault();
          if (typed !== null) window.alert("The name did not match. Nothing was deleted.");
        }
      }}
    >
      <input type="hidden" name={field} value={id} />
      <button className="btn btn-ghost !text-blocker hover:!bg-[var(--blocker-bg)]">Delete {what}</button>
    </form>
  );
}
