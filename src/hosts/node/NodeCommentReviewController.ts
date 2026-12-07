import { CommentReviewController, type ReviewComment, type OnReplyCallback } from "@/integrations/editor/CommentReviewController"

export class NodeCommentReviewController extends CommentReviewController {
	private comments: ReviewComment[] = []
	private pending?: ReviewComment
	setOnReplyCallback(_callback: OnReplyCallback): void {}
	async ensureCommentsViewDisabled(): Promise<void> {}
	addReviewComment(comment: ReviewComment): void {
		this.comments.push(comment)
	}
	startStreamingComment(
		filePath: string,
		startLine: number,
		endLine: number,
		relativePath?: string,
		fileContent?: string,
	): void {
		this.pending = { filePath, startLine, endLine, relativePath, fileContent, comment: "" }
		this.comments.push(this.pending)
	}
	appendToStreamingComment(chunk: string): void {
		if (this.pending) this.pending.comment += chunk
	}
	endStreamingComment(): void {
		this.pending = undefined
	}
	addReviewComments(comments: ReviewComment[]): void {
		this.comments.push(...comments)
	}
	clearAllComments(): void {
		this.pending = undefined
		this.comments = []
	}
	clearCommentsForFile(filePath: string): void {
		this.comments = this.comments.filter((comment) => comment.filePath !== filePath)
		if (this.pending?.filePath === filePath) this.pending = undefined
	}
	getThreadCount(): number {
		return this.comments.length
	}
	async closeDiffViews(): Promise<void> {}
	dispose(): void {
		this.clearAllComments()
	}
}
