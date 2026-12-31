// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * What the connector asks of the phone, and what the phone answers, in the
 * connector's own words. `phone.ts` implements it over Messages for web;
 * `collect.ts` knows nothing below it.
 *
 * Every `rowId` is a row number of this one phone. It is good for a request in
 * the same sync and never reaches a record: a new phone numbers all rows anew.
 */

export type Folder = "archive" | "inbox" | "spam_and_blocked";

export interface SourceParticipant {
	readonly address: string;
	readonly formatted: string | null;
	readonly isMe: boolean;
	readonly name: string | null;
	readonly rowId: string;
}

export interface SourceConversation {
	readonly folder: Folder;
	/** The global id of an RCS group: 32 lower-case hex digits. */
	readonly groupId: string | null;
	readonly isGroup: boolean;
	readonly lastMessageMs: number | null;
	readonly latestMessageRowId: string | null;
	readonly name: string | null;
	/** The other side's address, in a one-to-one conversation. */
	readonly otherAddress: string | null;
	readonly participants: readonly SourceParticipant[];
	readonly pinned: boolean;
	readonly rowId: string;
	readonly transport: "rcs" | "sms" | null;
	readonly unread: boolean;
}

export interface SourceFile {
	readonly contentType: string | null;
	readonly filename: string | null;
	readonly height: number | null;
	readonly partRowId: string | null;
	readonly sizeBytes: number | null;
	readonly width: number | null;
}

export interface SourceReaction {
	readonly emoji: string;
	readonly participantRowIds: readonly string[];
}

export interface SourceMessage {
	readonly files: readonly SourceFile[];
	readonly link: {
		readonly description: string | null;
		readonly title: string | null;
		readonly url: string;
	} | null;
	readonly reactions: readonly SourceReaction[];
	readonly replyToRowId: string | null;
	readonly rowId: string;
	readonly sender: SourceParticipant | null;
	readonly senderRowId: string | null;
	readonly sentMs: number;
	/** The phone's own status code; `records.ts` gives it a name. */
	readonly status: number;
	readonly statusText: string | null;
	readonly subject: string | null;
	readonly text: string | null;
	/** The phone's own transport code: 1 SMS, 2 and 3 MMS, 4 RCS. */
	readonly transport: number;
}

export interface MessagePage {
	/**
	 * Where the next older page begins: the time to give as `beforeMs`. Null when
	 * the phone said that this is the end. Messages sent in one millisecond are
	 * never split over two pages.
	 */
	readonly beforeMs: number | null;
	readonly messages: readonly SourceMessage[];
	/** Entries of the page that could not be decoded. */
	readonly unreadable: number;
}

/** Why the phone gave no answer. */
export type PhoneFailureReason =
	/** No answer in time, retries included. */
	| "phone_not_answering"
	| "rate_limited"
	/** The browser is no longer signed in or paired. */
	| "sign_in_required"
	/** Google could not be reached or kept failing. */
	| "source_unavailable"
	/** An answer came in a form this connector does not know. */
	| "source_unreadable";

export class PhoneFailure extends Error {
	readonly reason: PhoneFailureReason;

	constructor(reason: PhoneFailureReason, message: string) {
		super(message);
		this.name = "PhoneFailure";
		this.reason = reason;
	}
}

export type Original =
	| {
			readonly kind: "found";
			readonly pieces: AsyncIterable<Uint8Array>;
			readonly sizeBytes: number;
	  }
	/** There is no such message or file. */
	| { readonly kind: "missing" }
	/** The phone knows the file and did not hand it over after all asks. */
	| { readonly kind: "not_ready" }
	/** The file is larger than `maxBytes`. */
	| { readonly kind: "too_large"; readonly sizeBytes: number };

/** One request at a time. Every method throws only `PhoneFailure`. */
export interface Phone {
	/**
	 * Names this phone's numbering: while it is the same, a row number means what
	 * it meant in the last sync.
	 */
	readonly phoneId: string;
	/** All conversations of one folder, read to the end that the phone names. */
	listConversations(folder: Folder): Promise<{
		readonly conversations: readonly SourceConversation[];
		readonly unreadable: number;
	}>;
	/**
	 * One page, newest first: the newest messages, or those sent before
	 * `beforeMs`.
	 */
	listMessages(
		conversationRowId: string,
		beforeMs: number | null,
	): Promise<MessagePage>;
	/**
	 * Asks once for each file, so that the phone gets it ready while others are
	 * fetched. A failure is not said: the fetch meets it.
	 */
	prepareOriginals(
		files: readonly {
			readonly messageRowId: string;
			readonly partRowId: string | null;
		}[],
	): Promise<void>;
	/** Asks the phone for the file itself. `pieces` can be read once. */
	fetchOriginal(
		messageRowId: string,
		partRowId: string | null,
		maxBytes: number,
	): Promise<Original>;
	/** Ends the listening. Safe to call twice. */
	close(): Promise<void>;
}
