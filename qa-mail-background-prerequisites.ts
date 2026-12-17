// Explicit live read-only prerequisite probe. No mail/Keychain/config reads,
// no SFTP writes, no notifications and no service start/stop.
// Host, pinned host key and key path come from mail-background-config.ts.
import { Script } from 'scripting'
import { requireN1BackgroundConfig } from './mail-background-config'
async function main() {
  let ssh: SSHClient | undefined
  try {
    const config = requireN1BackgroundConfig()
    const key = await FileManager.readAsData(config.keyPath)
    const auth = SSHAuthenticationMethod.ed25519(config.username || 'root', key)
    if (!auth) throw new Error()
    ssh = await SSHClient.connect({ host: config.host, port: config.port, authenticationMethod: auth, trustedHostKeys: [config.hostKey], reconnect: 'never' })
    const code = [
      'import sys,os,json,ssl,socket,pathlib',
      'p=os.path.realpath("/opt")',
      'rows=[line.split() for line in pathlib.Path("/proc/mounts").read_text().splitlines()]',
      'rows=[r for r in rows if len(r)>3 and (p==r[1] or p.startswith(r[1].rstrip("/")+"/"))]',
      'm=max(rows,key=lambda r:len(r[1]))',
      'rc=pathlib.Path("/etc/rc.common").read_text()',
      'print(json.dumps({"python39":sys.version_info>=(3,9),"fixedPythonPath":os.access("/usr/bin/python3",os.X_OK),"privateStorageType":m[2] in ("ext2","ext3","ext4","btrfs","f2fs","xfs","overlay"),"dedicatedOptMount":m[1]!="/","optWritable":os.path.isdir(p) and os.access(p,os.W_OK),"initRunningAction":"running" in rc,"procdAvailable":pathlib.Path("/lib/functions/procd.sh").is_file()}))',
    ].join('\n')
    const quoted = "'" + code.replace(/'/g, "'\\''") + "'"
    const raw = await ssh.executeCommand('python3 -c ' + quoted, { inShell: false, includeStderr: false, maxResponseSize: 4096 })
    const values = JSON.parse(raw), safe: Record<string, boolean> = {}
    for (const field of ['python39', 'fixedPythonPath', 'privateStorageType', 'dedicatedOptMount', 'optWritable', 'initRunningAction', 'procdAvailable']) {
      if (typeof values[field] !== 'boolean') throw new Error()
      safe[field] = values[field]
    }
    Script.exit({ suite: 'n1-background-prerequisites-readonly', ...safe, mailCredentialReads: 0, serviceWrites: 0, notificationsSent: 0, rebootTested: false })
  } catch {
    Script.exit({ suite: 'n1-background-prerequisites-readonly', failed: true, mailCredentialReads: 0, serviceWrites: 0, notificationsSent: 0 })
  } finally { try { await ssh?.close() } catch {} }
}
void main()
