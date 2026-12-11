export interface Message { id: number; direction: 'customer'|'agent'|'other'; private: boolean; text: string; at: number; senderId?: number }
export interface Ticket { id: number; inboxId: number; status: 'open'|'pending'|'resolved'|'snoozed'|'other'; updatedAt: number; messages: Message[] }
export interface HelpdeskClient {
  ticket(id: number): Promise<Ticket>;
  list(status: 'open'|'pending'|'resolved', limit: number): AsyncIterable<Ticket>;
  privateNote(ticketId: number, text: string): Promise<{id?:number;senderId?:number}>;
  removePrivateDraft(ticket: Ticket, old: Message, replacement: {id?:number;senderId?:number}, prefix: string): Promise<void>;
  ticketUrl(id: number): string;
}
export interface ModelSelection {chatModel:string; embeddingModel:string}
export interface Provider {
  readonly namespace: string;
  embed(text: string, model: string): Promise<number[]>;
  generate(instruction: string, input: string, model: string): Promise<string>;
}
export interface Chunk {
  kind: 'doc'|'ticket'; source: string; ordinal: number; title: string; url: string; text: string;
  updatedAt: number; inboxId?:number; ticketId?:number;
}
export interface Evidence extends Chunk {score: number}
export const DIM = 1536;
export const substantive = (m: Message) => !m.private && m.direction !== 'other' && !!m.text.trim();
