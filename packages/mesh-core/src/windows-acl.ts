import { execFile } from "node:child_process";
import { promisify } from "node:util";

// Windows stat mode bits do not represent access by other SIDs.
const script = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
# Four failure codes per input, decoded by the TCP credential preflight.
$failure = 100
foreach ($path in (ConvertFrom-Json -InputObject $env:MESH_CREDENTIAL_FILES)) {
  if ($env:MESH_NEW_FILE -eq 'yes') {
    if (Test-Path -LiteralPath $path -PathType Container) {
      $acl = New-Object System.Security.AccessControl.DirectorySecurity
    } else {
      $acl = New-Object System.Security.AccessControl.FileSecurity
    }
    $acl.SetOwner($user)
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','Allow'))
    Set-Acl -LiteralPath $path -AclObject $acl
  }
  try {
    $acl = Get-Acl -LiteralPath $path
    if ($acl.GetOwner($sid) -ne $user) { exit $failure }
    $allowed = $acl.GetAccessRules($true, $true, $sid) | Where-Object { $_.AccessControlType -eq 'Allow' }
    if (!$allowed) { exit ($failure + 2) }
    if ($allowed | Where-Object { $_.IdentityReference -ne $user }) { exit ($failure + 1) }
  } catch {
    exit ($failure + 3)
  }
  $failure += 4
}
`;

export async function checkOwnerOnly(files: string[], mode: "verify" | "initialize") {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, MESH_CREDENTIAL_FILES: JSON.stringify(files), MESH_NEW_FILE: mode === "initialize" ? "yes" : "no" },
    timeout: 5000, windowsHide: true,
  });
}
