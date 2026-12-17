import { useLayoutEffect, useRef, useState } from "react";
import { projectLabels } from "../lib/recentProjects";
import { TAB_COLORS, tabColorHex } from "../lib/tabColors";
import { TAB_ICONS, tabIconDef } from "../lib/tabIcons";
import type { Appearance } from "../hooks/useProjectAppearance";
import { useBackdropDismiss } from "../lib/dialogBackdrop";

export function ProjectGlyph({ icon }: { icon?: string }) {
  const glyph = tabIconDef(icon);
  return <svg className="project-glyph" viewBox="0 0 16 16" aria-hidden="true"
    fillRule={glyph.evenodd ? "evenodd" : "nonzero"}>
    {glyph.paths.map(d => <path key={d} d={d} />)}
  </svg>;
}

interface Props {
  path: string;
  initial?: Appearance;
  color: string;
  onSave: (name: string, icon: string, color: string) => void;
  onClose: () => void;
}

export function ProjectEditor({ path, initial, color, onSave, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const folder = projectLabels(path).name;
  const [name, setName] = useState(initial?.name ?? folder);
  const [icon, setIcon] = useState(tabIconDef(initial?.icon).id);
  const [swatch, setSwatch] = useState(color);
  const backdrop = useBackdropDismiss(onClose);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    node.querySelector("input")?.select();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className="project-editor" aria-label="Edit project"
    onCancel={event => { event.preventDefault(); onClose(); }} {...backdrop}>
    <form onSubmit={e => { e.preventDefault(); onSave(name, icon, swatch); }}>
      <label>
        <span style={{ color: tabColorHex(swatch) ?? undefined }}><ProjectGlyph icon={icon} /></span>
        <input aria-label="Project name" value={name} placeholder={folder} maxLength={120}
          onChange={e => setName(e.target.value)} spellCheck={false} />
      </label>
      <p title={path} dir="rtl"><bdi dir="ltr">{path}</bdi></p>
      <div role="group" aria-label="Project icon" className="project-icons">
        {TAB_ICONS.map(({ id, label }) => <button key={id} type="button" title={label}
          aria-label={label} aria-pressed={icon === id} onClick={() => setIcon(id)}>
          <ProjectGlyph icon={id} />
        </button>)}
      </div>
      <div role="group" aria-label="Project color" className="project-swatches">
        {TAB_COLORS.map(({ id, label, hex }) => <button key={id} type="button" title={label}
          aria-label={label} aria-pressed={swatch === id} onClick={() => setSwatch(id)}>
          <span style={{ backgroundColor: hex }} />
        </button>)}
      </div>
      <footer>
        <button type="button" onClick={() => setName(folder)}>Use folder name</button>
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="submit">Save</button>
      </footer>
    </form>
  </dialog>;
}
