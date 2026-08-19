import * as vscode from 'vscode';

const SECTION = 'workbench.colorCustomizations';
const BACKUP_KEY = 'branchReview.tintBackup';
const APPLIED_KEY = 'branchReview.tintApplied';

const KEYS = [
  'statusBar.background',
  'statusBar.foreground',
  'statusBar.border',
  'statusBarItem.hoverBackground',
  'titleBar.activeBackground',
  'titleBar.activeForeground',
  'titleBar.inactiveBackground',
  'titleBar.inactiveForeground'
] as const;

type Customizations = Record<string, unknown>;

/** Testo nero o bianco a seconda di quanto è chiaro lo sfondo. */
function readableOn(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) { return '#000000'; }
  const n = parseInt(m[1], 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.45 ? '#000000' : '#ffffff';
}

function shade(hex: string, factor: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) { return hex; }
  const n = parseInt(m[1], 16);
  const out = [(n >> 16) & 255, (n >> 8) & 255, n & 255]
    .map((c) => Math.max(0, Math.min(255, Math.round(c * factor))))
    .map((c) => c.toString(16).padStart(2, '0'))
    .join('');
  return `#${out}`;
}

/**
 * Tinge barra di stato e barra del titolo per rendere ovvio che sei in modalità review.
 * Scrive nelle impostazioni utente, mai in quelle del workspace: `.vscode/settings.json`
 * finirebbe nel diff che stai rivedendo.
 */
export async function applyTint(ctx: vscode.ExtensionContext, color: string | null): Promise<void> {
  const already = ctx.workspaceState.get<string | null>(APPLIED_KEY) ?? null;
  if (already === color) { return; }

  const config = vscode.workspace.getConfiguration();
  const current = (config.get<Customizations>(SECTION) ?? {}) as Customizations;

  if (color === null) {
    const backup = ctx.workspaceState.get<Customizations>(BACKUP_KEY);
    const restored: Customizations = { ...current };
    for (const k of KEYS) {
      if (backup && k in backup) { restored[k] = backup[k]; }
      else { delete restored[k]; }
    }
    await config.update(SECTION, restored, vscode.ConfigurationTarget.Global);
    await ctx.workspaceState.update(BACKUP_KEY, undefined);
    await ctx.workspaceState.update(APPLIED_KEY, null);
    return;
  }

  // il backup si prende una volta sola: al secondo tint i valori sono già i nostri
  if (!ctx.workspaceState.get<Customizations>(BACKUP_KEY)) {
    const backup: Customizations = {};
    for (const k of KEYS) {
      if (k in current) { backup[k] = current[k]; }
    }
    await ctx.workspaceState.update(BACKUP_KEY, backup);
  }

  const fg = readableOn(color);
  await config.update(
    SECTION,
    {
      ...current,
      'statusBar.background': color,
      'statusBar.foreground': fg,
      'statusBar.border': shade(color, 0.8),
      'statusBarItem.hoverBackground': shade(color, 0.85),
      'titleBar.activeBackground': color,
      'titleBar.activeForeground': fg,
      'titleBar.inactiveBackground': shade(color, 0.9),
      'titleBar.inactiveForeground': fg
    },
    vscode.ConfigurationTarget.Global
  );
  await ctx.workspaceState.update(APPLIED_KEY, color);
}
