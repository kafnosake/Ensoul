/**
 * send-image —— 把一张图 / 一段视频**直接发进对话**给用户看（按磁盘路径）。
 *
 * 界面是核心画的（插件跑在主进程，画不了界面），所以这里只做两件事：认路径、
 * 然后喊核心的 `api.live.image()` / `api.live.video()` —— 内容就挂在这一轮的回答上，
 * 用户在对话里直接看见，不用去文件面板里翻。路径只认磁盘上的文件，不收 base64：
 * 塞进 workspace.json 会让它越滚越大（见 shared/types.ts 里 ChatMessage.images 那段）。
 *
 * 为什么单独一个插件、而不是塞进 comfyui：出图只是"发图"的一个来源。
 * 截图、跑出来的图表、别处下的参考图都走同一条路 —— 谁也不该依赖 ComfyUI 在不在。
 * 视频同理：ComfyUI 出的、别处下的一段片子，都从这儿发。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

/** 浏览器能直接显示的几种。别的（psd、tiff、svg）不发 —— 发过去也是个裂图框 */
const EXTS = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.avif'];

/** 浏览器 <video> 真能解的几种。mkv / avi 发过去只有黑框，所以不收 */
const VEXTS = ['.mp4', '.m4v', '.webm', '.ogv', '.mov'];

/**
 * 抽首帧当封面 —— 一行 ffmpeg 的事，但它是"发视频"和"发文件名"的分水岭。
 *
 * 为什么必须抽：
 *   · 对话里只画 `<video preload="metadata">` 时，很多编码在没解码的情况下
 *     第一帧是黑的，看起来像个空盒子；
 *   · 一屏好几段时，每段都挂个解码器很浪费 —— 封面是张 jpg，几乎不动用 CPU。
 *
 * 抽不出来（没有 ffmpeg / 片子坏了）**不算失败**：退回去让浏览器自己解首帧，
 * 那也还是画面，不是一行文件名。所以这里全程不抛，只返回空串。
 *
 * 落盘位置：跟图一样放临时目录，不进工作区（看一眼的东西不该出现在文件树里）。
 */
function grabPoster(src) {
  return new Promise((resolve) => {
    const out = path.join(os.tmpdir(), 'ensoul-video-poster', `p-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.jpg`);
    try {
      fs.mkdirSync(path.dirname(out), { recursive: true });
    } catch {
      resolve('');
      return;
    }
    let child;
    try {
      // 直接 spawn、不走 shell：路径带空格/中文/& 都不会被拆成两条命令
      child = spawn(
        'ffmpeg',
        // -ss 放在 -i 前面是跳着读（快）；0.5 秒而不是 0 —— 真正的第一帧常常是黑场
        ['-y', '-ss', '0.5', '-i', src, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', out],
        { windowsHide: true },
      );
    } catch {
      resolve('');
      return;
    }
    let err = '';
    child.stderr.on('data', (d) => {
      err += String(d);
      if (err.length > 4000) err = err.slice(-4000);
    });
    child.on('error', () => resolve(''));
    child.on('close', (code) => {
      // 短片不足 0.5 秒时 -ss 可能越过结尾：再试一次从 0 开始
      if (code === 0 && fs.existsSync(out)) {
        resolve(out);
        return;
      }
      let again;
      try {
        again = spawn('ffmpeg', ['-y', '-i', src, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '4', out], {
          windowsHide: true,
        });
      } catch {
        resolve('');
        return;
      }
      again.on('error', () => resolve(''));
      again.on('close', (c2) => resolve(c2 === 0 && fs.existsSync(out) ? out : ''));
    });
  });
}

module.exports = {
  name: 'send-image',
  description: t('把一张图片或一段视频按路径直接发进对话（用户在对话里直接看见画面）'),

  setup(api) {
    const root = () => api.workspace;

    api.addTool(
      {
        name: 'send_image', kits: ['art'],
        description:
          t('把一张图直接发进对话给用户看（PNG / JPEG / WebP / GIF / BMP / AVIF）。')
          + t('path 给工作区里的相对路径或本机绝对路径 —— 截图、图表、下载来的参考图都能发，')
          + t('发完用户在对话里直接看见，不用让他去文件面板里找。'),
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: t('图片路径：工作区相对路径，或者本机绝对路径') },
          },
          required: ['path'],
        },
        level: 'read',
      },
      (args, ctx) => {
        const raw = String((args && args.path) || '').trim().replace(/^["']|["']$/g, '');
        if (!raw) return t('path 得给：图在工作区里的路径，或者本机的绝对路径。');

        const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root(), raw);
        let size = 0;
        try {
          const st = fs.statSync(abs);
          if (!st.isFile()) return `${raw} 是个目录，不是文件 —— 发图得给具体某个图片文件。`;
          size = st.size;
        } catch {
          return `找不到这个文件：${raw}。给工作区里的相对路径，或者一个本机绝对路径。`;
        }

        const ext = path.extname(abs).toLowerCase();
        if (!EXTS.includes(ext)) {
          return `${ext || '（没有扩展名）'} 不是能直接显示的图片格式，认这些：${EXTS.join(' ')}。`;
        }

        const panelId = ctx && ctx.panelId;
        // 老核心（没重启过）里没有 api.live：那就直说发不出去，别假装成功
        if (!panelId || !api.live || typeof api.live.image !== 'function') {
          return `图找到了（${raw}，${Math.round(size / 1024)} KB），但这一轮没挂在对话上，发不出去。`;
        }
        api.live.image(panelId, abs);
        return `已经把 ${path.basename(abs)}（${Math.round(size / 1024)} KB）发进对话了，用户直接看得见 —— 你不用再把路径贴一遍给他。`;
      },
    );

    /**
     * 发视频 —— **带首帧封面**，所以对话里先看见画面、点一下才播。
     *
     * 将第一帧提取为 JPEG 封面，通过 LiveSink.video 和视频路径一起发送。
     */
    api.addTool(
      {
        name: 'send_video', kits: ['art'],
        description:
          t('把一段视频发进对话给用户看（mp4 / m4v / webm / ogv / mov）。')
          + t('会自动抽第一帧当封面，所以对话里先看见画面、点一下才播 —— 不是一行文件名。')
          + t('path 给工作区相对路径或本机绝对路径；用户说"发给我看看这段视频"时用它。'),
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: t('视频路径：工作区相对路径，或者本机绝对路径') },
            poster: {
              type: 'string',
              description: t('可选：自己指定一张封面图（不写就自动抽第一帧）'),
            },
          },
          required: ['path'],
        },
        level: 'read',
      },
      async (args, ctx) => {
        const raw = String((args && args.path) || '').trim().replace(/^["']|["']$/g, '');
        if (!raw) return t('path 得给：视频在工作区里的路径，或者本机的绝对路径。');

        const abs = path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(root(), raw);
        let size = 0;
        try {
          const st = fs.statSync(abs);
          if (!st.isFile()) return `${raw} 是个目录，不是文件 —— 发视频得给具体某个视频文件。`;
          size = st.size;
        } catch {
          return `找不到这个文件：${raw}。给工作区里的相对路径，或者一个本机绝对路径。`;
        }

        const ext = path.extname(abs).toLowerCase();
        if (!VEXTS.includes(ext)) {
          return `${ext || '（没有扩展名）'} 浏览器多半播不了，认这些：${VEXTS.join(' ')}。`
            + (ext === '.mkv' || ext === '.avi' ? '这两种要先转一道（ffmpeg -i in.mkv out.mp4）。' : '');
        }

        const panelId = ctx && ctx.panelId;
        if (!panelId || !api.live || typeof api.live.video !== 'function') {
          return `视频找到了（${raw}，${(size / 1048576).toFixed(1)} MB），但这一轮没挂在对话上，发不出去。`
            + '（这种多半是核心还没重启 —— 新的视频通道要重启之后才在。）';
        }

        // 封面：用户给了就用他的，没给就抽一帧（抽不出来也不影响发送）
        const given = String((args && args.poster) || '').trim().replace(/^["']|["']$/g, '');
        let poster = '';
        if (given) {
          const p = path.isAbsolute(given) ? given : path.resolve(root(), given);
          if (fs.existsSync(p)) poster = p;
        }
        if (!poster) poster = await grabPoster(abs);

        api.live.video(panelId, abs, poster || undefined);
        return `已经把 ${path.basename(abs)}（${(size / 1048576).toFixed(1)} MB）发进对话了`
          + (poster ? '，封面是抽出来的第一帧' : '；封面没抽出来（本机没有 ffmpeg 或者片子读不动），播放器会自己解首帧')
          + ' —— 用户直接看得见，你不用再把路径贴一遍。';
      },
    );
  },
};
