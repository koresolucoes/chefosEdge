// Optional platform package installed by embedded-postgres on Windows x64 only.
// Keep the narrow API used by Windows fixtures visible to other hosts.
declare module '@embedded-postgres/windows-x64' {
  export const pg_ctl: string;
}
