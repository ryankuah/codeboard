// Registers all built-in board card components.
// To add a new card type in the future:
// 1. Register its core metadata & prompt/context hooks in src/core/cards.ts
// 2. Create src/ui/cards/<kind>-card.tsx calling registerCardUI(...)
// 3. Import it here.
import './thread-card'
import './doc-card'
import './html-card'
import './media-card'
import './browser-card'
import './terminal-card'
import './devtools-card'
import './device-card'
import './file-cards'
