const fs = require('fs');
const p = 'run.js';
let s = fs.readFileSync(p, 'utf8');

// 1) add NO_SANDBOX const
if (!s.includes('const NO_SANDBOX')) {
  s = s.replace(/const ENABLE_55922_PROXY[^\n]*\n/, (m) =>
    m +
    "// Some environments require --no-sandbox to keep Chromium stable.\n" +
    "// Default: enabled (set NO_SANDBOX=0 to disable)\n" +
    "const NO_SANDBOX = process.env.NO_SANDBOX !== \"0\";\n"
  );
}

// 2) add buildChromeArgs helper (right after ensureArtifactsDir)
if (!s.includes('function buildChromeArgs(')) {
  s = s.replace(
    /function ensureArtifactsDir\(\) \{[\s\S]*?\}\n\n/,
    (m) =>
      m +
      "function buildChromeArgs(extra = []) {\n" +
      "  const base = [\"--start-maximized\", \"--disable-blink-features=AutomationControlled\"];\n" +
      "  const sandbox = NO_SANDBOX ? [\"--no-sandbox\", \"--disable-setuid-sandbox\"] : [];\n" +
      "  const all = [...base, ...sandbox, ...(extra || [])];\n" +
      "  const seen = new Set();\n" +
      "  return all.filter((a) => {\n" +
      "    if (seen.has(a)) return false;\n" +
      "    seen.add(a);\n" +
      "    return true;\n" +
      "  });\n" +
      "}\n\n"
  );
}

// 3) replace the literal args array with buildChromeArgs()
s = s.replace(
  /args:\s*\[\"--start-maximized\",\s*\"--disable-blink-features=AutomationControlled\"\],/g,
  'args: buildChromeArgs(),'
);

fs.writeFileSync(p, s, 'utf8');
console.log('[patch] applied no-sandbox defaults');
