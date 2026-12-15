// Build a fresh npm package from a verified, standalone CPython 3.11 installation.
// No install hooks or input programs are run. SOURCE may also contain private state.
import { createHash } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const [source, output, platform = process.platform + '-' + process.arch + (process.platform === 'linux'
  ? process.report.getReport().header.glibcVersionRuntime ? '-gnu' : '-musl' : '')] = process.argv.slice(2)
const commit = '54b915b58624151495ed2be2043df6dbe1dafdaa'
const version = '0.6.0-1'
const name = '@lemoncat7/dsh-companions-runtime-' + platform
const [os, cpu, abi] = platform.split('-')
const win = os === 'win32'
const sdk = 'versions/' + commit
const hash = (value, encoding = 'hex') => createHash('sha256').update(value).digest(encoding)
const json = value => JSON.stringify(value, null, 2) + '\n'
const files = Object.create(null)
let bytes = 0

function requireValid(ok, label) {
  if (!ok) throw Error('Invalid runtime input: ' + label)
}

// Resolve each component separately. Never follow a directory link, a RECORD traversal
// or a launcher symlink. The sole launcher we copy is the actual interpreter binary.
const directories = new Set()
function checked(path, directory = false) {
  requireValid(/^[A-Za-z0-9_][A-Za-z0-9_.+-]*(\/[A-Za-z0-9_][A-Za-z0-9_.+-]*)*$/.test(path), 'path')
  const parts = path.split('/')
  let current = source
  for (const [i, part] of parts.entries()) {
    current = join(current, part)
    const dir = directory || i < parts.length - 1
    if (dir && directories.has(current)) continue
    const info = lstatSync(current)
    requireValid(dir ? info.isDirectory() : info.isFile() && info.nlink === 1 && info.size <= 80_000_000, path)
    if (dir) directories.add(current)
  }
  return current
}
const read = path => readFileSync(checked(path))
const list = path => readdirSync(checked(path, true)).sort()
function emit(path, content, mode = 0o644) {
  const dest = join(output, path)
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, content, { flag: 'wx', mode })
  chmodSync(dest, mode)
  if (path !== 'package.json' && path !== 'runtime.json') {
    files[path] = hash(content)
    bytes += Buffer.byteLength(content)
  }
}
const copy = path => emit(path, read(path))

function includeSdk() {
  const active = JSON.parse(read('active.json'))
  requireValid(active.commit === commit && active.version === '0.6.0', 'active.json')
  const sources = ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'pyproject.toml']
  function collect(dir) {
    for (const entry of list(sdk + '/' + dir)) {
      const path = dir + '/' + entry
      if (/^(?:plugin|skills|companion-conversation|agents|references|static)$/.test(entry)) collect(path)
      else if (/^[\w-]+\.(py|json|md|yaml|js|css|html|txt)$/.test(entry)) sources.push(path)
    }
  }
  collect('src/companion_engine')
  const manifest = {}
  for (const path of sources.sort()) {
    const data = read(sdk + '/' + path)
    manifest[path] = hash(data)
    emit(sdk + '/' + path, data)
  }
  // SHA-256 of the sorted path -> SHA-256 map for the pinned upstream tree.
  requireValid(hash(JSON.stringify(manifest)) === '9ba393e4f0449b41b3eba9081b981220d0cb8296f812b043387ee7b2d0286913', 'SDK digest')
  const release = json({ commit, version: active.version, summary: 'docs: acknowledge user growth and operations contributors' })
  emit('active.json', release)
  emit(sdk + '/release.json', release)
}

function includeDependencies() {
  const required = ('annotated_types anyio certifi h11 httpcore httpx idna pydantic pydantic_core ' +
    'typing_extensions typing_inspection tzdata').split(' ')
  if (os === 'darwin') required.push('keyring')
  const allowed = new Set([...required, 'sniffio'])
  if (os === 'darwin') for (const dep of ['keyring', 'jaraco_classes', 'jaraco_functools', 'jaraco_context',
    'more_itertools', 'importlib_metadata', 'zipp', 'backports_tarfile']) allowed.add(dep)
  const included = new Set()
  for (const dist of list('deps')) {
    const pkg = /^([a-z0-9_.]+)-[\d.]+\.dist-info$/.exec(dist)?.[1].replaceAll('.', '_')
    if (!allowed.has(pkg)) continue
    requireValid(!included.has(pkg), 'duplicate dependency ' + pkg)
    included.add(pkg)
    let license = false
    const prefix = pkg.replace(/^(jaraco|backports)_/, '$1/')
    // Read only wheel-listed modules, licenses and the required data files. No local
    // installer metadata, bin scripts, credentials or untracked package files.
    for (const line of read('deps/' + dist + '/RECORD').toString().split(/\r?\n/)) {
      const [path, digest] = line.split(',')
      if (!path) continue
      const notice = path.startsWith(dist + '/') &&
        /^(?:licenses\/)*(?:LICENSE|NOTICE|COPYING|COPYRIGHT)[\w.-]*$/i.test(path.slice(dist.length + 1))
      const module = pkg === 'tzdata' ? /^tzdata\/(?:zoneinfo\/)?(?:__init__\.py|UTC)$/.test(path)
        : path === prefix + '.py' || path.startsWith(prefix + '/') && /^(?:\w+\/)+\w+\.py$/.test(path)
      const native = pkg === 'pydantic_core' && /^pydantic_core\/_pydantic_core\.[\w.-]+\.(so|pyd)$/.test(path)
      if (!(notice || module || native || path === dist + '/METADATA' ||
          pkg === 'certifi' && path === 'certifi/cacert.pem')) continue
      if (native) {
        const arch = cpu === 'x64' ? 'x86_64' : 'aarch64'
        const target = win ? 'win_amd64.pyd' : os === 'darwin' ? 'darwin.so' : arch + '-linux-' + abi + '.so'
        requireValid(path.endsWith(target), 'pydantic_core platform')
      }
      const data = read('deps/' + path)
      requireValid(digest === 'sha256=' + hash(data, 'base64url'), path)
      emit('deps/' + path, data)
      license ||= notice
    }
    requireValid(license, pkg + ' license')
  }
  for (const dep of required)
    requireValid(included.has(dep) && (files['deps/' + dep + '/__init__.py'] || files['deps/' + dep + '.py']), dep)
  for (const path of ['certifi/cacert.pem', 'tzdata/zoneinfo/UTC']) requireValid(files['deps/' + path], path)
  requireValid(Object.keys(files).some(p => p.startsWith('deps/pydantic_core/_pydantic_core.')), 'pydantic_core')
}

const stdPackages = new Set(('asyncio collections concurrent ctypes curses dbm email encodings html http ' +
  'importlib json logging multiprocessing re sqlite3 tomllib unittest urllib wsgiref xml xmlrpc zoneinfo').split(' '))
const subPackages = new Set(('concurrent/futures ctypes/macholib email/mime importlib/metadata importlib/resources ' +
  'multiprocessing/dummy xml/dom xml/etree xml/parsers xml/sax').split(' '))
const extensions = new Set(('_asyncio _bisect _blake2 _bz2 _codecs_cn _codecs_hk _codecs_iso2022 _codecs_jp _codecs_kr ' +
  '_codecs_tw _contextvars _crypt _csv _ctypes _curses _curses_panel _datetime _dbm _decimal _elementtree _fcntl ' +
  '_gdbm _hashlib _heapq _json _lzma _md5 _multibytecodec _multiprocessing _opcode _overlapped _pickle _posixshmem ' +
  '_posixsubprocess _queue _random _scproxy _sha1 _sha256 _sha3 _sha512 _socket _sqlite3 _ssl _statistics _struct ' +
  '_uuid _winapi _zoneinfo array binascii cmath fcntl grp math mmap msvcrt pyexpat resource select termios unicodedata ' +
  'winsound zlib').split(' '))
const stdModules = new Set(('__future__ _aix_support _bootsubprocess _collections_abc _compat_pickle _compression ' +
  '_markupbase _osx_support _py_abc _pydecimal _pyio _sitebuiltins _strptime _threading_local _weakrefset ' +
  'abc argparse ast base64 bdb bisect bz2 calendar cgi cmd code codecs codeop colorsys configparser contextlib ' +
  'contextvars copy copyreg crypt csv dataclasses datetime decimal difflib dis doctest enum filecmp fileinput fnmatch ' +
  'fractions ftplib functools genericpath getopt getpass gettext glob graphlib gzip hashlib heapq hmac imaplib imp ' +
  'inspect io ipaddress keyword linecache locale lzma mimetypes netrc ntpath nturl2path numbers opcode operator ' +
  'optparse os pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posixpath pprint pty py_compile ' +
  'pydoc queue quopri random reprlib rlcompleter runpy sched secrets selectors shelve shlex shutil signal site ' +
  'smtplib socket socketserver sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct ' +
  'subprocess symtable sysconfig tarfile tempfile textwrap threading timeit token tokenize traceback tracemalloc tty ' +
  'types typing uuid warnings weakref webbrowser zipfile zipimport').split(' '))
function standardLibrary(root) {
  function modules(dir) {
    for (const entry of list(dir)) {
      if (/^\w+\.py$/.test(entry)) copy(dir + '/' + entry)
      else if (subPackages.has(dir.slice(root.length + 1) + '/' + entry)) modules(dir + '/' + entry)
    }
  }
  for (const entry of list(root)) {
    const path = root + '/' + entry
    if (stdPackages.has(entry)) modules(path)
    else if (entry === 'lib-dynload') {
      for (const lib of list(path)) if (/^\w+\.cpython-311-[\w-]+\.so$/.test(lib) && extensions.has(lib.split('.')[0]))
        copy(path + '/' + lib)
    } else if (/^_sysconfigdata_[\w-]+\.py$/.test(entry)) {
      // uv rewrites build-time paths to the installer's home. Keep only runtime TZ lookup.
      checked(path)
      emit(path, 'build_time_vars = {"TZPATH": "/usr/share/zoneinfo:/usr/lib/zoneinfo:/etc/zoneinfo"}\n')
    } else if (/^\w+\.py$/.test(entry) && stdModules.has(entry.slice(0, -3))) copy(path)
  }
  for (const module of ['encodings', 'sqlite3', 'tomllib', 'urllib', 'zoneinfo'])
    requireValid(files[root + '/' + module + '/__init__.py'], module)
}

function matchesPlatform(exe) {
  if (win) {
    const pe = exe.readUInt32LE(60)
    return exe.readUInt16LE() === 0x5a4d && exe.readUInt32LE(pe) === 0x4550 && exe.readUInt16LE(pe + 4) === 0x8664
  }
  if (os === 'linux') return exe.readUInt32BE() === 0x7f454c46 && exe.readUInt16LE(18) === (cpu === 'x64' ? 62 : 183)
  const type = cpu === 'x64' ? 0x01000007 : 0x0100000c
  if (exe.readUInt32LE() === 0xfeedfacf) return exe.readUInt32LE(4) === type
  const stride = new Map([[0xcafebabe, 20], [0xcafebabf, 32]]).get(exe.readUInt32BE())
  if (stride) for (let i = 0; i < exe.readUInt32BE(4); i++) if (exe.readUInt32BE(8 + i * stride) === type) return true
  return false
}

function includePython() {
  if (win) {
    const executable = read('python/python.exe')
    requireValid(matchesPlatform(executable), 'PE architecture')
    emit('python/python.exe', executable, 0o755)
    copy('python/LICENSE.txt')
    copy('python/python311.dll')
    const entries = list('python')
    const zip = entries.includes('python311.zip')
    if (zip) copy('python/python311.zip')
    else standardLibrary('python/Lib')
    for (const dir of entries.includes('DLLs') ? ['python', 'python/DLLs'] : ['python']) {
      for (const file of list(dir)) {
        const library = /^(?:python3|vcruntime140(?:_1)?|libcrypto-3(?:-x64)?|libssl-3(?:-x64)?|libffi-\d+|sqlite3)\.dll$/i.test(file)
        if (library || file.endsWith('.pyd') && extensions.has(file.slice(0, -4))) copy(dir + '/' + file)
      }
    }
    emit('python/python311._pth', (zip ? 'python311.zip' : 'Lib') + '\n.\nDLLs\n')
  } else {
    const bin = list('python/bin').includes('python3.11') ? 'python/bin/python3.11' : 'python/bin/python3'
    const executable = read(bin)
    requireValid((lstatSync(checked(bin)).mode & 0o111) !== 0, 'interpreter mode')
    requireValid(matchesPlatform(executable), 'interpreter architecture')
    emit('python/bin/python3', executable, 0o755)
    const shared = os === 'darwin' ? 'libpython3.11.dylib' : 'libpython3.11.so.1.0'
    if (executable.includes(Buffer.from(shared + '\0'))) copy('python/lib/' + shared)
    copy('python/lib/python3.11/LICENSE.txt')
    standardLibrary('python/lib/python3.11')
  }
  emit('python/NOTICE.txt', 'Standalone CPython 3.11 runtime subset for Anima Brain. Development files, optional modules and installation paths have been removed.\n')
}

function build() {
  requireValid(source && output && process.argv.length <= 5, 'usage: SOURCE OUT [platform-key]')
  requireValid(/^(linux-(?:x64|arm64)-(?:gnu|musl)|darwin-(?:x64|arm64)|win32-x64)$/.test(platform), 'platform')
  requireValid(lstatSync(source).isDirectory(), 'source directory')
  const dest = join(realpathSync(dirname(resolve(output))), basename(resolve(output)))
  const diff = relative(realpathSync(source), dest)
  requireValid(diff.startsWith('..' + sep) || isAbsolute(diff), 'output must be outside source')
  mkdirSync(output, { mode: 0o755 })
  try {
    includeSdk()
    includeDependencies()
    includePython()
    const manifest = json({ format: 1, platform, version, commit,
      files: Object.fromEntries(Object.keys(files).sort().map(path => [path, files[path]])) })
    emit('runtime.json', manifest)
    emit('package.json', json({ name, version, os: [os], cpu: [cpu],
      ...(abi && { libc: [abi === 'gnu' ? 'glibc' : 'musl'] }),
      license: 'SEE LICENSE IN versions/' + commit + '/THIRD_PARTY_NOTICES.md',
      files: ['python', 'deps', 'versions', 'active.json', 'runtime.json'] }))
    console.log(JSON.stringify({ name, platform, version, commit, sha256: hash(manifest), count: Object.keys(files).length, bytes }))
  } catch (error) {
    rmSync(output, { recursive: true, force: true })
    throw error
  }
}

try { build() } catch (error) {
  console.error(error.code || error.message)
  process.exitCode = 1
}
