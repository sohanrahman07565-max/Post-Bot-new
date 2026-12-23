// Style the transcript without changing the original stream seen by the agent.
export function terminalTone({type, text}: {type: string; text: string}) {
  if (type === 'sys') {
    if (text === '[exit 0]') return 'success';
    if (/^\[exit -?\d+\]$/.test(text)) return 'stderr';
  }
  if (type === 'stderr' || type === 'stdout') {
    if (/^\s*(?:npm\s+warn(?:ing)?\b|warning:|\(node:\d+\)\s+\w*Warning:)/i.test(text)) return 'warning';
    if (/^\s*npm\s+(?:error\b|err!)/i.test(text)) return 'stderr';
    if (/^\s*npm\s+(?:notice|info)\b/i.test(text)) return 'log';
  }
  return type;
}
