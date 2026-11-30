// =====================================================
// FO OCR upload — memory only, single document, 10MB
// =====================================================

const multer = require("multer");

const OCR_MAX_BYTES = 10 * 1024 * 1024;

const ALLOWED_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/heic",
  "image/heif",
  "application/pdf",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: OCR_MAX_BYTES, files: 1 },
  fileFilter(_req, file, cb) {
    const mime = String(file?.mimetype || "")
      .toLowerCase()
      .trim();
    // image/jpg is non-standard but accepted by product allow-list
    const normalized = mime === "image/jpg" ? "image/jpeg" : mime;
    if (!ALLOWED_MIME_TYPES.has(mime) && !ALLOWED_MIME_TYPES.has(normalized)) {
      const err = new Error(
        `Unsupported file type "${mime || "unknown"}". Allowed: PNG, JPEG, JPG, WEBP, HEIC, HEIF, PDF.`,
      );
      err.code = "UNSUPPORTED_MIME";
      err.status = 400;
      return cb(err);
    }
    return cb(null, true);
  },
});

function ocrUploadSingle(req, res, next) {
  upload.single("document")(req, res, (err) => {
    if (!err) return next();
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({
          success: false,
          message: "File too large. Maximum size is 10 MB.",
        });
      }
      if (err.code === "LIMIT_UNEXPECTED_FILE") {
        return res.status(400).json({
          success: false,
          message: "Unexpected file field. Use field name 'document'.",
        });
      }
      return res.status(400).json({
        success: false,
        message: err.message || "Invalid upload",
      });
    }
    if (err?.code === "UNSUPPORTED_MIME" || err?.status === 400) {
      return res.status(400).json({
        success: false,
        message: err.message || "Unsupported file type",
      });
    }
    return next(err);
  });
}

module.exports = {
  OCR_MAX_BYTES,
  ALLOWED_MIME_TYPES,
  ocrUploadSingle,
};
