const status = document.getElementById('runtime-status')
if (status) {
  status.textContent = `Mounted at ${window.location.pathname} (origin: ${window.location.origin}).`
}
