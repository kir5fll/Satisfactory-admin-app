export async function invoke(method, args = {}) {
  if (window.desktop) return window.desktop.invoke(method, args);
  const response = await fetch('/__local', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Preview': '1' }, body: JSON.stringify({ method, args }) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Ошибка локального подключения.');
  return data.result;
}
