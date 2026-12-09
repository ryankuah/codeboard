// The signup form the hero recording's agent adds to the demo site (posts to the site server's /api/waitlist).
const WAITLIST_FORM = `<form id="waitlist">
      <input name="email" type="email" placeholder="you@company.com" required>
      <button>Join the waitlist</button>
    </form>
    <p class="note" id="note">Join 1,200 teams on the waitlist.</p>
    <script>
      document.getElementById('waitlist').onsubmit = async (e) => {
        e.preventDefault()
        const email = e.target.email.value
        const res = await fetch('/api/waitlist', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) })
        const note = document.getElementById('note')
        note.textContent = res.ok ? "You're on the list. We'll be in touch." : 'Something went wrong.'
        note.className = res.ok ? 'note done' : 'note'
        if (res.ok) e.target.reset()
      }
    </script>`

module.exports = { WAITLIST_FORM }
