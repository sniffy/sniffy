import { test, type Page } from '@playwright/test';
import { writeFile } from 'node:fs/promises';

/** Recreate Docusaurus' former external-link glyph for visual-neutral shell captures. */
export async function prepareShellScreenshot(page: Page): Promise<void> {
  await page.locator('a:has(> [data-testid="github-star-count"])').evaluateAll((links) => {
    for (const link of links) {
      if (link.hasAttribute('data-shell-original-html')) continue;
      link.setAttribute('data-shell-original-html', link.innerHTML);
      link.setAttribute('data-shell-original-class', link.className);
      link.setAttribute(
        'class',
        link.classList.contains('navbar__link') ? 'navbar__item navbar__link' : 'menu__link',
      );
      link.replaceChildren('GitHub');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('width', '13.5');
      svg.setAttribute('height', '13.5');
      svg.style.marginLeft = '0.3rem';
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#theme-svg-external-link');
      svg.append(use);
      link.append(svg);
    }
  });

  if (process.env.SNIFFY_SITE_DIAGNOSTICS === '1') {
    // Record the live page before Playwright injects the screenshot-only stylesheet.
    const layout = await page.evaluate(() => ({
      route: location.pathname,
      theme: document.documentElement.dataset.theme,
      viewport: [innerWidth, innerHeight],
      dpr: devicePixelRatio,
      locale: navigator.language,
      userAgent: navigator.userAgent,
      fonts: document.fonts.status,
      documentHeight: document.documentElement.scrollHeight,
      bodyHeight: document.body.scrollHeight,
      elements: Array.from(
        document.querySelectorAll('main, section, h1, h2, h3, p, pre, code, img'),
        (element) => {
          const style = getComputedStyle(element);
          return {
            tag: element.localName,
            id: element.id,
            className: element.className,
            box: element.getBoundingClientRect().toJSON(),
            fontFamily: style.fontFamily,
            fontSize: style.fontSize,
            fontWeight: style.fontWeight,
            lineHeight: style.lineHeight,
            letterSpacing: style.letterSpacing,
            textWrap: style.textWrap,
            whiteSpace: style.whiteSpace,
            margin: style.margin,
            padding: style.padding,
            gap: style.gap,
            image:
              element instanceof HTMLImageElement
                ? [element.naturalWidth, element.naturalHeight, element.complete]
                : undefined,
          };
        },
      ),
    }));
    const browser = page.context().browser()?.version();
    await writeFile(test.info().outputPath('layout.json'), JSON.stringify({ browser, ...layout }));
  }
}
