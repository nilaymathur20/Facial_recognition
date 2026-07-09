const fs = require("fs/promises");

function dataUrlToBuffer(dataUrl) {
    const [, payload = ""] = String(dataUrl).split(",");
    return Buffer.from(payload, "base64");
}

function normalizeContent(content, encoding = "utf8") {
    if (content == null) return Buffer.alloc(0);
    if (Buffer.isBuffer(content)) return content;
    if (content instanceof ArrayBuffer) return Buffer.from(content);
    if (ArrayBuffer.isView(content)) return Buffer.from(content.buffer);
    if (typeof content === "string" && content.startsWith("data:")) return dataUrlToBuffer(content);
    return Buffer.from(String(content), encoding);
}

async function writeFile(filePath, content, options = {}) {
    const data = normalizeContent(content, options.encoding);
    await fs.writeFile(filePath, data);
    return { ok: true, filePath };
}

module.exports = {
    writeFile
};
