/**
 * A literal personal home path with a user segment, in POSIX or Windows form.
 * A bare home prefix (for example in a test asserting its absence) is not a
 * leak and must not trip the audit check.
 */
const HOME_PATH = /(?<![A-Za-z0-9._-])[\\/](?:home|Users)[\\/][A-Za-z0-9][A-Za-z0-9._-]*/;

export function hasHomePath(text: string): boolean {
  return HOME_PATH.test(text);
}
