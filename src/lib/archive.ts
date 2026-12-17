/** 支持解压的压缩包扩展名（与后端 localfs::archive_kind 保持一致）。 */
const ARCHIVE_RE = /\.(tar\.gz|tgz|tar|zip|gz)$/i;

export function isArchiveName(name: string): boolean {
  return ARCHIVE_RE.test(name);
}

/** 去掉压缩扩展名，用于生成同名解压目录。 */
export function archiveStem(name: string): string {
  return name.replace(/\.(tar\.gz|tgz|tar|zip|gz)$/i, "");
}
