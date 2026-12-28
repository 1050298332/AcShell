import { invoke } from "@tauri-apps/api/core";
import type {
  AccountLists,
  ClientStats,
  FileEntry,
  FileMeta,
  Forward,
  ForwardInfo,
  JarDecompileResult,
  JarInfo,
  JarSaveOptions,
  JarSaveResult,
  JarText,
  OpenInfo,
  RdpInfo,
  Session,
  SessionImportResult,
  ServerTime,
  ShellCommandList,
  StoredSecret,
  VncInfo,
  X11Status,
  X11TestResult,
} from "../types";

export const api = {
  sessions: () => invoke<Session[]>("sessions_all"),
  saveSession: (session: Session) => invoke<Session[]>("session_save", { session }),
  deleteSession: (id: string) => invoke<Session[]>("session_delete", { id }),
  reorderSessions: (ids: string[]) =>
    invoke<Session[]>("sessions_reorder", { ids }),
  exportSessions: (path: string) => invoke<number>("sessions_export", { path }),
  importSessions: (path: string) =>
    invoke<SessionImportResult>("sessions_import", { path }),
  importSessionsList: (sessions: Session[]) =>
    invoke<SessionImportResult>("sessions_import_list", { sessions }),
  exportConfig: (path: string, json: string) =>
    invoke<void>("config_export", { path, json }),
  importConfig: (path: string) => invoke<string>("config_import", { path }),
  secretGet: (sessionId: string) =>
    invoke<StoredSecret | null>("secret_get", { sessionId }),
  secretSave: (sessionId: string, password: string, username?: string) =>
    invoke<void>("secret_save", { sessionId, password, username }),
  secretDelete: (sessionId: string) => invoke<void>("secret_delete", { sessionId }),
  clientStats: () => invoke<ClientStats>("client_stats"),
  serverStats: (termId: string) =>
    invoke<ClientStats>("server_stats", { termId }),
  serverTime: (termId: string) => invoke<ServerTime>("server_time", { termId }),
  shellCommands: (termId: string, flavor: string) =>
    invoke<ShellCommandList>("shell_commands", { termId, flavor }),
  knownHosts: () => invoke<[string, string][]>("known_hosts_all"),
  forgetHost: (host: string) => invoke<void>("known_hosts_forget", { host }),

  importSshConfig: () =>
    invoke<{ sessions: Session[]; imported: number; skipped: number }>("ssh_config_import"),

  forwardList: (termId: string) => invoke<ForwardInfo[]>("forward_list", { termId }),
  forwardStart: (termId: string, forward: Forward) =>
    invoke<ForwardInfo>("forward_start", { termId, forward }),
  forwardStop: (termId: string, id: string) =>
    invoke<void>("forward_stop", { termId, id }),

  terminalOpen: (a: {
    termId: string;
    sessionId: string;
    password?: string;
    passphrase?: string;
    cols: number;
    rows: number;
    motdEnabled?: boolean;
  }) => invoke<OpenInfo>("terminal_open", a),
  terminalWrite: (termId: string, data: string) =>
    invoke<void>("terminal_write", { termId, data }),
  terminalResize: (termId: string, cols: number, rows: number) =>
    invoke<void>("terminal_resize", { termId, cols, rows }),
  terminalClose: (termId: string) => invoke<void>("terminal_close", { termId }),

  vncStart: (termId: string, sessionId: string) =>
    invoke<VncInfo>("vnc_start", { termId, sessionId }),
  vncStop: (termId: string) => invoke<void>("vnc_stop", { termId }),

  rdpStart: (
    termId: string,
    sessionId: string,
    opts: { user?: string; password?: string; width: number; height: number },
  ) =>
    invoke<RdpInfo>("rdp_start", {
      termId,
      sessionId,
      user: opts.user,
      password: opts.password,
      width: opts.width,
      height: opts.height,
    }),
  rdpStop: (termId: string) => invoke<void>("rdp_stop", { termId }),

  sftpList: (termId: string, path: string) =>
    invoke<FileEntry[]>("sftp_list", { termId, path }),
  sftpHome: (termId: string) => invoke<string | null>("sftp_home", { termId }),
  sftpDownload: (termId: string, id: string, remote: string, local: string) =>
    invoke<void>("sftp_download", { termId, id, remote, local }),
  sftpUpload: (termId: string, id: string, local: string, remoteDir: string) =>
    invoke<string>("sftp_upload", { termId, id, local, remoteDir }),
  sftpCancel: (id: string) => invoke<boolean>("sftp_cancel", { id }),
  sftpMkdir: (termId: string, path: string) =>
    invoke<void>("sftp_mkdir", { termId, path }),
  sftpRename: (termId: string, from: string, to: string) =>
    invoke<void>("sftp_rename", { termId, from, to }),
  sftpRemove: (termId: string, path: string) =>
    invoke<void>("sftp_remove", { termId, path }),
  sftpCreateFile: (termId: string, path: string) =>
    invoke<void>("sftp_create_file", { termId, path }),
  sftpReadText: (termId: string, path: string) =>
    invoke<string>("sftp_read_text", { termId, path }),
  sftpWriteText: (termId: string, path: string, content: string) =>
    invoke<void>("sftp_write_text", { termId, path, content }),
  sftpSha256: (termId: string, path: string) =>
    invoke<string>("sftp_sha256", { termId, path }),
  sftpStat: (termId: string, path: string) =>
    invoke<FileMeta>("sftp_stat", { termId, path }),
  sftpAccounts: (termId: string) =>
    invoke<AccountLists>("sftp_accounts", { termId }),
  sftpSetPerms: (termId: string, path: string, mode: number, recursive: boolean) =>
    invoke<void>("sftp_set_perms", { termId, path, mode, recursive }),
  sftpSetOwner: (
    termId: string,
    path: string,
    owner: string | null,
    group: string | null,
    recursive: boolean,
  ) =>
    invoke<void>("sftp_set_owner", { termId, path, owner, group, recursive }),
  sftpCopy: (termId: string, sources: string[], destDir: string) =>
    invoke<string[]>("sftp_copy", { termId, sources, destDir }),
  sftpMove: (termId: string, sources: string[], destDir: string) =>
    invoke<string[]>("sftp_move", { termId, sources, destDir }),
  sftpCompress: (termId: string, path: string) =>
    invoke<string>("sftp_compress", { termId, path }),
  sftpExtract: (termId: string, path: string, dest?: string | null) =>
    invoke<string>("sftp_extract", { termId, path, dest: dest ?? null }),

  x11Status: () => invoke<X11Status>("x11_status"),
  x11Start: () => invoke<X11Status>("x11_start"),
  x11Stop: () => invoke<X11Status>("x11_stop"),
  x11InstallXquartz: () => invoke<X11Status>("x11_install_xquartz"),
  x11Test: () => invoke<X11TestResult>("x11_test"),

  openUrl: (url: string) => invoke<void>("open_url", { url }),

  localHome: () => invoke<string>("local_home"),
  localList: (path: string) => invoke<FileEntry[]>("local_list", { path }),
  localMkdir: (path: string) => invoke<void>("local_mkdir", { path }),
  localRename: (from: string, to: string) =>
    invoke<void>("local_rename", { from, to }),
  localRemove: (path: string) => invoke<void>("local_remove", { path }),
  localImport: (sources: string[], destDir: string) =>
    invoke<string[]>("local_import", { sources, destDir }),
  localExport: (src: string, dest: string) =>
    invoke<void>("local_export", { src, dest }),
  localCreateFile: (path: string) => invoke<void>("local_create_file", { path }),
  localOpen: (path: string) => invoke<void>("local_open", { path }),
  localReveal: (path: string) => invoke<void>("local_reveal", { path }),
  localReadText: (path: string) => invoke<string>("local_read_text", { path }),
  localWriteText: (path: string, content: string) =>
    invoke<void>("local_write_text", { path, content }),
  localSha256: (path: string) => invoke<string>("local_sha256", { path }),
  localStat: (path: string) => invoke<FileMeta>("local_stat", { path }),
  localAccounts: () => invoke<AccountLists>("local_accounts"),
  localSetPerms: (path: string, mode: number, recursive: boolean) =>
    invoke<void>("local_set_perms", { path, mode, recursive }),
  localSetOwner: (
    path: string,
    owner: string | null,
    group: string | null,
    recursive: boolean,
  ) =>
    invoke<void>("local_set_owner", { path, owner, group, recursive }),
  localCopy: (sources: string[], destDir: string) =>
    invoke<string[]>("local_copy", { sources, destDir }),
  localMove: (sources: string[], destDir: string) =>
    invoke<string[]>("local_move", { sources, destDir }),
  localCompress: (paths: string[], dest?: string | null) =>
    invoke<string>("local_compress", { paths, dest: dest ?? null }),
  localExtract: (archive: string, dest?: string | null) =>
    invoke<string>("local_extract", { archive, dest: dest ?? null }),

  jarOpen: (path: string) => invoke<JarInfo>("jar_open", { path }),
  jarReadEntry: (path: string, entry: string) =>
    invoke<JarText>("jar_read_entry", { path, entry }),
  jarSaveEntry: (path: string, entry: string, content: string, options: JarSaveOptions) =>
    invoke<JarSaveResult>("jar_save_entry", { path, entry, content, options }),
  jarExportText: (path: string, content: string) =>
    invoke<void>("jar_export_text", { path, content }),
  jarDecompileClass: (path: string, entry: string) =>
    invoke<JarDecompileResult>("jar_decompile_class", { path, entry }),
};

export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
