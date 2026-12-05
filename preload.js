const { contextBridge, ipcRenderer } = require('electron');

// The only main-process channels the UI may call.
const CHANNELS = new Set([
    'add_remote_with_plugin', 'add_to_cron', 'cancel_test', 'check_latency', 'check_legacy_state',
    'delete_config_backup', 'delete_remote', 'fix_config_permissions', 'get_app_version',
    'get_available_plugins', 'get_cron_entries', 'get_health', 'get_remote_config', 'get_remotes',
    'mount_remote', 'open_file_dialog', 'open_folder', 'recover_mount', 'remove_from_cron',
    'remove_legacy_crons', 'remove_orphan_cron', 'remove_orphan_dirs', 'resolve_interrupted',
    'select_file', 'test_connection', 'unlock_config', 'unmount_legacy_mounts', 'unmount_remote',
    'update_remote_with_plugin'
]);

contextBridge.exposeInMainWorld('api', {
    invoke: (channel, data) => (CHANNELS.has(channel)
        ? ipcRenderer.invoke(channel, data)
        : Promise.reject(new Error(`Unknown channel ${channel}`))),
    shell: {
        openExternal: (url) => ipcRenderer.invoke('open_external', url)
    }
});

// Also expose a flag to let the frontend know it's running in Electron
contextBridge.exposeInMainWorld('isElectron', true);
