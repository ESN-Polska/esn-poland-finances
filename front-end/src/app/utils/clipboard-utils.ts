/**
 * Copies plain text to the system clipboard with an execCommand fallback for non-secure contexts.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
  const clean = (text || '').trim();
  if (!clean || typeof document === 'undefined') return false;
  try {
    if (typeof navigator !== 'undefined' && navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean);
      return true;
    }
    const textarea = document.createElement('textarea');
    textarea.value = clean;
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
