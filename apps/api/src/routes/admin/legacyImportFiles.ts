import { parseLegacyImportText } from "@flamenode/server-core/legacyImport/parse";
import { selectLegacyParsedFileRange } from "@flamenode/server-core/legacyImport/range";
import {
  legacyImportStringField,
  LEGACY_IMPORT_MAX_FILES,
  LEGACY_IMPORT_MAX_FILE_BYTES,
  LEGACY_IMPORT_MAX_TOTAL_BYTES,
  validateLegacyImportSelectedRows,
} from "./legacyImportInput.ts";

/**
 * MIG-0645 U02: HTTP multipart preview file selection boundary.
 * Deliberately unmounted: security gates (origin, session, admin write/CostGuard)
 * MUST execute before the caller invokes this function.
 *
 * Dependencies permit the CURRENT parse/range algorithms to be migrated
 * separately without importing any Next.js server modules into Hono.
 */
export type LegacyImportFileLike = {
  name: string;
  size: number;
  text: () => Promise<string>;
};
export type LegacyImportParsedFile = {
  name: string;
  rows: Record<string, unknown>[];
  rowOffset?: number;
};
export type LegacyImportFileRange = {
  fileName: string;
  sourceRows: number;
  startRow: number;
  endRow: number;
  selectedRows: number;
};

export type LegacyImportReadResult =
  | {
      ok: true;
      parsed: LegacyImportParsedFile[];
      fileRanges: LegacyImportFileRange[];
      sourceRowCount: number;
      rowCount: number;
    }
  | {
      ok: false;
      status: 400 | 413;
      body: {
        ok: false;
        message: string;
        file_ranges?: LegacyImportFileRange[];
        requires_repreview?: boolean;
      };
    };

function utf8ByteLengthUpTo(text: string, limit: number): number {
  if (text.length > limit) return limit + 1;
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > limit) return bytes;
  }
  return bytes;
}

export async function readLegacyImportPreviewFiles(args: {
  formData: FormData;
  files: readonly LegacyImportFileLike[];
  parseText?: (name: string, text: string) => LegacyImportParsedFile;
  selectRange?: (
    file: LegacyImportParsedFile,
    range: { start: string; end: string },
  ) => { file: LegacyImportParsedFile; range: LegacyImportFileRange };
}): Promise<LegacyImportReadResult> {
  // Match CURRENT RH-002 failure order: count first, then check and parse each
  // file in sequence. An earlier malformed file takes precedence over a later
  // oversized file. Each individual file is bounded before its text() call.
  const files = args.files;
  if (!Array.isArray(files) || files.length === 0) return {
    ok: false, status: 400, body: { ok: false, message: "JSON・CSV・TSVファイルを選択してください。" },
  };
  if (files.length > LEGACY_IMPORT_MAX_FILES) return {
    ok: false, status: 400,
    body: { ok: false, message: `ファイル数は最大${LEGACY_IMPORT_MAX_FILES}件です。` },
  };

  let declaredTotalBytes = 0;
  let actualTotalBytes = 0;
  const parsed: LegacyImportParsedFile[] = [];
  const fileRanges: LegacyImportFileRange[] = [];
  for (let i = 0; i < files.length; i += 1) {
    if (!Object.hasOwn(files, i)) {
      return {
        ok: false, status: 400,
        body: { ok: false, message: "JSON・CSV・TSVファイルを選択してください。" },
      };
    }
    const file = files[i];
    if (!file || typeof file !== "object" || typeof file.text !== "function") {
      return {
        ok: false, status: 400,
        body: { ok: false, message: "JSON・CSV・TSVファイルを選択してください。" },
      };
    }
    const rawName = file.name;
    const fileName = typeof rawName === "string" ? rawName : "";
    const fileSize = file.size;
    if (typeof fileSize !== "number" || !Number.isFinite(fileSize) || fileSize < 0 || fileSize > LEGACY_IMPORT_MAX_FILE_BYTES) return {
      ok: false, status: 400,
      body: { ok: false, message: `${fileName}: 1ファイル2MBまでです。大きいファイルは物理分割してください。` },
    };
    declaredTotalBytes += fileSize;
    if (declaredTotalBytes > LEGACY_IMPORT_MAX_TOTAL_BYTES) return {
      ok: false, status: 400,
      body: { ok: false, message: "ファイル合計は4MBまでです。複数回に分けてください。" },
    };
    try {
      const content = await file.text();
      if (typeof content !== "string") {
        throw new Error(`${fileName || "legacy-data.json"}: 取り込める行を検出できませんでした。`);
      }
      const actualBytes = utf8ByteLengthUpTo(content, LEGACY_IMPORT_MAX_FILE_BYTES);
      if (actualBytes > LEGACY_IMPORT_MAX_FILE_BYTES) {
        return {
          ok: false,
          status: 400,
          body: { ok: false, message: `${fileName}: 1ファイル2MBまでです。大きいファイルは物理分割してください。` },
        };
      }
      actualTotalBytes += actualBytes;
      if (actualTotalBytes > LEGACY_IMPORT_MAX_TOTAL_BYTES) {
        return {
          ok: false,
          status: 400,
          body: { ok: false, message: "ファイル合計は4MBまでです。複数回に分けてください。" },
        };
      }
      const parsedFile = (args.parseText ?? parseLegacyImportText)(fileName, content);
      const index = parsed.length;
      const ranged = (args.selectRange ?? selectLegacyParsedFileRange)(parsedFile, {
        start: legacyImportStringField(args.formData, `range_start_${index}`),
        end: legacyImportStringField(args.formData, `range_end_${index}`),
      });
      parsed.push(ranged.file);
      fileRanges.push(ranged.range);
    } catch (cause) {
      return {
        ok: false,
        status: 400,
        body: {
          ok: false,
          message: cause instanceof Error ? cause.message : `${file.name}: 解析に失敗しました。`,
        },
      };
    }
  }

  const sourceRowCount = fileRanges.reduce((sum, range) => sum + range.sourceRows, 0);
  const rowCount = parsed.reduce((sum, file) => sum + file.rows.length, 0);
  const rowError = validateLegacyImportSelectedRows(rowCount);
  if (rowError) return {
    ok: false,
    status: rowError.status,
    body: {
      ok: false,
      message: rowError.message,
      file_ranges: fileRanges,
      requires_repreview: false,
    },
  };

  return { ok: true, parsed, fileRanges, sourceRowCount, rowCount };
}
