/**
 * Determinity's brand facts, in one place (determinity:brand).
 *
 * Determinity is a fork of Trinity by Ability AI. The UI shows the Determinity
 * name and mark, and credits Trinity with a "Powered by Trinity" link to the
 * upstream project. Upstream files read these values instead of repeating
 * them; each such file is listed in homeserver/UPSTREAM-EDITS.yaml.
 *
 * `poweredBy.showLogo` stays false; the credit is text only. No Trinity logo
 * file ships in this folder, and no Trinity logo is shown next to the credit
 * or anywhere else in the UI.
 */
import markLight from './mark-light.svg'
import markDark from './mark-dark.svg'
// The font licences are imported so the build ships them next to the font files.
import plexSansLicense from './fonts/LICENSE-ibm-plex-sans.txt?url'
import plexMonoLicense from './fonts/LICENSE-ibm-plex-mono.txt?url'

export const BRAND = Object.freeze({
  name: 'Determinity',
  tagline: 'A home-server layer for Trinity',
  workspaceName: 'Determinity Workspace',
  // Small print on the sign-in page.
  independence: 'Determinity is an independent fork of Trinity by Ability AI. Not affiliated with or endorsed by Ability AI.',
  fontLicenses: Object.freeze({ sans: plexSansLicense, mono: plexMonoLicense }),
  mark: Object.freeze({ light: markLight, dark: markDark, alt: 'Determinity' }),
  poweredBy: Object.freeze({
    text: 'Powered by Trinity',
    href: 'https://github.com/abilityai/trinity',
    showLogo: false,
    // Set to an imported asset only together with showLogo: true.
    logo: null,
  }),
})

/** Whether the credit may show a logo: both the switch and an asset are needed. */
export function poweredByShowsLogo(poweredBy = BRAND.poweredBy) {
  return poweredBy.showLogo === true && Boolean(poweredBy.logo)
}
