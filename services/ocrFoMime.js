// =====================================================
// MIME allow-list + magic-byte sniff for FO OCR uploads
// =====================================================

const { ALLOWED_MIME_TYPES } = require("../middleware/ocrUpload");

/**
 * Detect MIME from buffer magic bytes where practical.
 * HEIC/HEIF: ISO BMFF ftyp brand check.
 */
function detectMimeFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 3) return null;

  // JPEG
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  // PNG
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return "image/png";
  }
  // PDF
  if (
    buffer.length >= 4 &&
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46
  ) {
    return "application/pdf";
  }
  // WebP: RIFF....WEBP
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return "image/webp";
  }
  // HEIC/HEIF: ....ftyp + brand
  if (
    buffer.length >= 12 &&
    buffer[4] === 0x66 &&
    buffer[5] === 0x74 &&
    buffer[6] === 0x79 &&
    buffer[7] === 0x70
  ) {
    const brand = buffer.slice(8, 12).toString("ascii").toLowerCase();
    const heicBrands = new Set([
      "heic",
      "heix",
      "hevc",
      "hevx",
      "mif1",
      "msf1",
      "heif",
    ]);
    if (heicBrands.has(brand)) {
      return brand.startsWith("hei") ? "image/heic" : "image/heif";
    }
  }

  return null;
}

function normalizeDeclaredMime(mime) {
  const m = String(mime || "")
    .toLowerCase()
    .trim();
  if (m === "image/jpg") return "image/jpeg";
  return m;
}

/**
 * Validate declared MIME + buffer content.
 * @returns {{ ok: true, mimeType: string } | { ok: false, status: number, message: string }}
 */
function validateOcrUploadFile(file) {
  if (!file || !Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
    return {
      ok: false,
      status: 400,
      message: "No document uploaded. Use field name 'document'.",
    };
  }

  const declared = normalizeDeclaredMime(file.mimetype);
  const declaredAllowed =
    ALLOWED_MIME_TYPES.has(declared) ||
    ALLOWED_MIME_TYPES.has(String(file.mimetype || "").toLowerCase());
  if (!declaredAllowed) {
    return {
      ok: false,
      status: 400,
      message: `Unsupported file type "${declared || "unknown"}". Allowed: PNG, JPEG, JPG, WEBP, HEIC, HEIF, PDF.`,
    };
  }

  const sniffed = detectMimeFromBuffer(file.buffer);
  const heifFamily = (m) => m === "image/heic" || m === "image/heif";

  if (sniffed) {
    const okMatch =
      sniffed === declared ||
      (heifFamily(sniffed) && heifFamily(declared)) ||
      (declared === "image/jpeg" && sniffed === "image/jpeg");
    if (!okMatch) {
      return {
        ok: false,
        status: 400,
        message:
          "File content does not match the declared type. Upload was rejected.",
      };
    }
  } else if (
    declared === "image/png" ||
    declared === "image/jpeg" ||
    declared === "application/pdf" ||
    declared === "image/webp"
  ) {
    return {
      ok: false,
      status: 400,
      message:
        "File content could not be verified as the declared type. Upload was rejected.",
    };
  }

  const mimeType = sniffed || declared;
  return { ok: true, mimeType };
}

module.exports = {
  detectMimeFromBuffer,
  normalizeDeclaredMime,
  validateOcrUploadFile,
};
