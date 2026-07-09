const { Notification } = require("electron");

function showNotification({ title = "Vision Monitor", body = "" } = {}) {
    if (!Notification.isSupported()) {
        return { ok: false, error: "Desktop notifications are not supported on this system." };
    }

    new Notification({ title, body }).show();
    return { ok: true };
}

module.exports = {
    showNotification
};
