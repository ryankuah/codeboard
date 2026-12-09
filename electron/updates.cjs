// The packaged Mac app uses the GitHub feed written to Resources/app-update.yml.
function createUpdates(updater, showMessage, currentVersion) {
  let pending
  let manual = false
  let ready
  let prompting = false

  async function offerRestart() {
    if (prompting) return
    prompting = true
    try {
      const { response } = await showMessage({
        type: 'info', message: `Codeboard ${ready} is ready to install.`,
        detail: 'Restart now or finish your work and update when you quit.',
        buttons: ['Restart and install', 'Later'], defaultId: 1, cancelId: 1,
      })
      if (response === 0) updater.quitAndInstall()
    } finally {
      prompting = false
    }
  }

  updater.on('error', error => console.warn('Codeboard update:', error?.message || String(error)))
  updater.on('update-downloaded', info => {
    ready = info.version
    void offerRestart().catch(() => {})
  })

  async function run() {
    try {
      const result = await updater.checkForUpdates()
      if (result?.isUpdateAvailable) await result.downloadPromise
      else if (manual && result) await showMessage({ type: 'info', message: `Codeboard ${currentVersion} is up to date.` })
    } catch (error) {
      if (manual) await showMessage({ type: 'warning', message: 'Could not update Codeboard.', detail: error?.message || String(error) })
    } finally {
      manual = false
      pending = undefined
    }
  }

  return function check(interactive = false) {
    if (ready) return interactive ? offerRestart() : Promise.resolve()
    if (interactive) manual = true
    pending ??= run()
    return pending
  }
}

module.exports = { createUpdates }
