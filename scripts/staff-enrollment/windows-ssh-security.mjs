/** Windows built-in OpenSSH only. Reads ACL/signature/hash evidence; never repairs
 * permissions, enrolls a key, loads a profile or changes execution policy. */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
export const WINDOWS_SSH = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
export const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const execute = promisify(execFile);
const refuse = () => { throw new Error('ENROLLMENT_WINDOWS_SSH_TRUST_REQUIRED'); };
const pathAllowed = p => typeof p === 'string' && /^C:\\[A-Za-z0-9_. -]+(?:\\[A-Za-z0-9_. -]+)+$/.test(p)
  && p.split('\\').slice(1).every(part=>part!=='.'&&part!=='..'&&!/[. ]$/.test(part));
export const WINDOWS_TRUST_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $sidType = [System.Security.Principal.SecurityIdentifier]
  $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $trustedInstaller = (New-Object System.Security.Principal.NTAccount('NT SERVICE','TrustedInstaller')).Translate($sidType).Value
  function Describe([string] $path) {
    $item = Get-Item -LiteralPath $path -Force
    $reparse = $false
    $cursor = $item
    while ($null -ne $cursor) {
      if (($cursor.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $reparse = $true }
      if ($cursor -is [System.IO.FileInfo]) { $cursor = $cursor.Directory } else { $cursor = $cursor.Parent }
    }
    $acl = Get-Acl -LiteralPath $path
    $rules = @($acl.GetAccessRules($true,$true,$sidType) | ForEach-Object {
      @{ sid=$_.IdentityReference.Value; allow=($_.AccessControlType -eq 'Allow'); rights=[int]$_.FileSystemRights }
    })
    @{ path=$item.FullName; file=($item -is [System.IO.FileInfo]); reparse=$reparse;
       owner=$acl.GetOwner($sidType).Value; protected=$acl.AreAccessRulesProtected;
       canonical=$acl.AreAccessRulesCanonical; rules=$rules; size=$item.Length;
       sha256=(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
  }
  $binary = 'C:\Windows\System32\OpenSSH\ssh.exe'
  $signature = Get-AuthenticodeSignature -LiteralPath $binary
  @{ userSid=$current; trustedInstallerSid=$trustedInstaller;
     identity=(Describe $env:AQLAN_SSH_IDENTITY_FILE); knownHosts=(Describe $env:AQLAN_SSH_HOSTS_FILE);
     binary=(Describe $binary); signatureStatus=[string]$signature.Status;
     signerSubject=$signature.SignerCertificate.Subject } | ConvertTo-Json -Depth 6 -Compress
} catch { [Console]::Error.WriteLine('ENROLLMENT_WINDOWS_SSH_TRUST_REQUIRED'); exit 1 }
`;
/** Pure verifier is separately exercised with synthetic Windows ACL evidence. */
export function validateWindowsSshEvidence(a, evidence) {
  if (!pathAllowed(a.identityFile) || !pathAllowed(a.knownHostsFile)
    || !/^[a-f0-9]{64}$/.test(a.sshSha256 ?? '')
    || !/^S-1-5-21-(?:\d+-){3}\d+$/.test(evidence?.userSid ?? '')
    || !/^S-1-5-80-(?:\d+-){4}\d+$/.test(evidence?.trustedInstallerSid ?? '')) refuse();
  const system = ['S-1-5-18','S-1-5-32-544',evidence.trustedInstallerSid];
  for (const [file,path,hash,secret] of [[evidence.identity,a.identityFile,a.identitySha256,true],
    [evidence.knownHosts,a.knownHostsFile,a.knownHostsSha256,true],[evidence.binary,WINDOWS_SSH,a.sshSha256,false]]) {
    if (!file || typeof file.path!=='string' || file.path.toLowerCase()!==path.toLowerCase()
      || file.file!==true || file.reparse!==false || file.canonical!==true
      || !Number.isSafeInteger(file.size) || file.size<=0 || file.size>(secret?65536:50*1024*1024)
      || !/^[a-f0-9]{64}$/.test(hash ?? '') || file.sha256!==hash || !Array.isArray(file.rules) || !file.rules.length) refuse();
    if (secret && (file.owner!==evidence.userSid || file.protected!==true)) refuse();
    if (!secret && !system.includes(file.owner)) refuse();
    const allowed=secret?[evidence.userSid,'S-1-5-18','S-1-5-32-544']:system;
    for (const rule of file.rules) {
      if (typeof rule.allow!=='boolean' || !Number.isInteger(rule.rights) || rule.rights<0 || typeof rule.sid!=='string') refuse();
      // Private/trust files: any allow to others refused. Binary: ordinary users
      // may read/execute, but not write/delete/change permissions or ownership.
      if (rule.allow && !allowed.includes(rule.sid) && (secret || (rule.rights & 0xD0156)!==0)) refuse();
    }
  }
  if (evidence.signatureStatus!=='Valid' || typeof evidence.signerSubject!=='string'
    || !/(?:^|,\s*)O=Microsoft Corporation(?:,|$)/.test(evidence.signerSubject)) refuse();
  return Object.freeze({binary:WINDOWS_SSH});
}
/** Actual inspector is Windows-only; the exec hook is trusted test/runtime code.
 * Neither arbitrary commands nor script text come from mapping/plan input. */
export async function inspectWindowsSshFiles(a, run = execute) {
  if (process.platform!=='win32' && run===execute) refuse();
  if (!pathAllowed(a.identityFile) || !pathAllowed(a.knownHostsFile)) refuse();
  try {
    const {stdout}=await run(WINDOWS_POWERSHELL,['-NoLogo','-NoProfile','-NonInteractive','-EncodedCommand',
      Buffer.from(WINDOWS_TRUST_SCRIPT,'utf16le').toString('base64')],{
      windowsHide:true,timeout:5000,killSignal:'SIGKILL',maxBuffer:65536,
      env:{SystemRoot:'C:\\Windows',AQLAN_SSH_IDENTITY_FILE:a.identityFile,AQLAN_SSH_HOSTS_FILE:a.knownHostsFile},
    });
    return validateWindowsSshEvidence(a,JSON.parse(stdout));
  } catch { refuse(); }
}
