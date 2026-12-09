import { createRoot } from 'react-dom/client'
import '@fontsource-variable/geist'
import '@fontsource/ibm-plex-mono/latin-400.css'
import './base.css'
import './style.css'
import './cards'
import { App } from './app'

createRoot(document.getElementById('root')!).render(<App />)
