import { Controller, Get, Req, Res } from '@nestjs/common';
import { check, ref, upstream, token, type Request, type Response } from './core';

// Guard previously built classroom bundles too. These controls navigate the current
// browsing context to the site root, which is never valid inside the editor frame.
export const embedGuard = `<style data-pilot-embed>
header button:has(svg.lucide-arrow-left),button:has(img[alt="MENTRA"]),nav[aria-label="课件导航"]{display:none!important}
</style><script data-pilot-embed>
if(window.parent!==window){
  const isHome=(e)=>e.target instanceof Element && e.target.closest('header button:has(svg.lucide-arrow-left),button:has(img[alt="MENTRA"])');
  document.addEventListener('click',e=>{if(isHome(e)){e.preventDefault();e.stopImmediatePropagation()}},true);
  window.navigation?.addEventListener('navigate',e=>{
    const dest=new URL(e.destination.url);
    if(e.navigationType!=='traverse' && e.cancelable && dest.origin===location.origin && ['/','/courses','/pilot','/teacher','/student'].includes(dest.pathname))e.preventDefault();
  });
}
</script>`;

@Controller()
export class Preview {
  @Get(['classroom/:id', 'classroom-player/:id']) async frame(@Req() r: Request, @Res() res: Response) {
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Security-Policy': "frame-ancestors 'self'",
      'X-Frame-Options': 'SAMEORIGIN',
    });
    const mode = r.query.embedded;
    check(mode === 'course-workspace' || mode === 'player', 404);
    const id = ref.parse(r.params.id);
    const target = new URL(
      (r.path.startsWith('/classroom-player/') ? '/classroom-player/' : '/classroom/') + id,
      upstream,
    );
    target.searchParams.set('embedded', mode);
    if (r.query.replay === '1') target.searchParams.set('replay', '1');
    const cookie = token(r);
    if (!cookie) return res.status(401).send('登录已失效，请在主窗口重新登录。');
    const response = await fetch(target, {
      redirect: 'manual',
      signal: AbortSignal.timeout(16000),
      headers: { cookie: 'agentedu_session=' + cookie, accept: 'text/html' },
    });
    if (response.status === 401 || response.status === 307)
      return res.status(401).send('登录已失效，请在主窗口重新登录。');
    if (!response.ok)
      return res.status(response.status).send('课件加载失败，请确认课程权限后重新打开。');
    const html = await response.text();
    check(/<head[^>]*>/i.test(html), 502, '无效课件响应');
    res.type('html').send(html.replace(/<head(?:\s[^>]*)?>/i, (head) => head + embedGuard));
  }
}
