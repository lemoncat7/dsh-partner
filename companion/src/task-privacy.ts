// Shared by transfer, input projection and outward text. A match indicates
// possible private material. It does not diagnose intent or prove a login.
export const sensitive=/(?:\b(?:authorization|password|api[_-]?key|access[_-]?token)\b["']?\s*[:=]|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bBearer\s+[\w.-]{10,})/i
