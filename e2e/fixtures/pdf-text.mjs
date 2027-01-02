import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// The PDF is passed as a file. A PDF sent over stdin sometimes never reached its
// end on macOS, and a blocked synchronous call also stops the test's own timeout.
export function pdfText(bytes) {
  const folder = mkdtempSync(path.join(tmpdir(), "sweet-house-pdf-text-"));
  try {
    const file = path.join(folder, "document.pdf");
    writeFileSync(file, bytes);
    return execFileSync(process.env.SWEET_HOUSE_PYTHON || process.env.SWEET_HOUSE_PYTHON_BIN || "python3", ["-c",
      "import sys; from pypdf import PdfReader; sys.stdout.buffer.write('\\n'.join(p.extract_text() or '' for p in PdfReader(sys.argv[1]).pages).encode())", file],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
