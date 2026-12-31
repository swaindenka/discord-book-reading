/** Saves text the page made itself as a file. */
export function downloadText(filename: string, text: string, type = 'text/plain') {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  link.download = filename.replace(/[\\/:*?"<>|\n]+/g, ' ').trim().slice(0, 120);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/** Text as a Markdown quote, with characters that would format it escaped. */
export function markdownQuote(text: string) {
  return text
    .trim()
    .split(/\s*\n\s*/)
    .map((line) => `> ${markdownText(line)}`)
    .join('\n');
}

export const markdownText = (text: string) => text.replace(/([\\`*_[\]<>#])/g, '\\$1');
