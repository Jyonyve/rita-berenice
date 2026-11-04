// Runtime uploads are served by the authenticated Express image handler.
export const isBundledPublicAsset = (relativePath: string): boolean => {
  const path = relativePath.replaceAll('\\', '/').replace(/^\/+/, '');
  if (path === 'temp_image' || path.startsWith('temp_image/')) return false;
  const defaults = ['assets/character/new_character.webp', 'assets/user/new_user.webp'];
  if (defaults.includes(path)) return true;
  return !['assets/character/', 'assets/profile/', 'assets/user/'].some((prefix) => path.startsWith(prefix));
};
