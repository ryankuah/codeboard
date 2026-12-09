// Built-in Image and Video cards.
import React from 'react'
import { Film, Image as ImageIcon } from 'lucide-react'
import { registerCardUI } from '../card-registry'
import type { CardBodyProps } from '../card-registry'
import { resolveAssetUrl } from '../rich'

function ImageCardBody({ board, card }: CardBodyProps) {
  return (
    <div className="rf-media-preview" aria-label={card.title}>
      {card.asset && <img src={resolveAssetUrl(board.projectId, card.asset)} alt={card.title} draggable={false} />}
    </div>
  )
}

function VideoCardBody({ board, card, active }: CardBodyProps) {
  return (
    <div className="rf-media-preview" aria-label={card.title}>
      {card.asset && <video src={resolveAssetUrl(board.projectId, card.asset)} controls={active} className="nodrag" />}
    </div>
  )
}

registerCardUI({
  kind: 'image',
  addMenu: { label: 'Image or video', hint: 'Pick files from disk', order: 60, keywords: 'picture photo media file' },
  iconClass: 'media',
  icon: (size = 13) => <ImageIcon size={size} className="item-icon media" />,
  Body: ImageCardBody,
})

registerCardUI({
  kind: 'video',
  iconClass: 'media',
  icon: (size = 13) => <Film size={size} className="item-icon media" />,
  Body: VideoCardBody,
})
