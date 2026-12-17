import { VStack } from 'scripting'
import { MailChatReader } from './mail-chat-reader'
import { mailChatReference } from './mail-chat-core'
import { fixture, body, fullContent } from './qa-mail-chat-preview'

export default function FullReaderPreview({ appearance = 'light', large = false, failed = false }: { appearance?: 'light' | 'dark'; large?: boolean; failed?: boolean }) {
  return <VStack dynamicTypeSize={large ? 'xxxLarge' : 'large'} frame={{ maxWidth: 'infinity', maxHeight: 'infinity' }}><MailChatReader reference={mailChatReference(fixture, body)} current={() => true} appearance={appearance} preview read={async () => { if (failed) throw new Error('synthetic-unavailable'); return fullContent }} /></VStack>
}
