import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { SiteHeader } from "./LiveTicker";
import "./Notice.css";

/** Shared frame: header, a live status line for assistive tech, and the main landmark. */
export function Shell({ status, children }: { status: string; children: ReactNode }) {
	return (
		<div style={{ minHeight: "100vh", background: "var(--bg-primary)" }}>
			{/* First tab stop: jump past the header straight to the page's content. */}
			<a
				href="#main"
				className="skip-link"
				onClick={(e) => {
					// Move focus as well as the view, so the next Tab continues from the content.
					e.preventDefault();
					document.getElementById("main")?.focus();
				}}
			>
				Skip to content
			</a>
			<SiteHeader />
			<div role="status" className="sr-only">
				{status}
			</div>
			<main id="main" tabIndex={-1} style={{ outline: "none" }}>
				{children}
			</main>
		</div>
	);
}

/** A centred message with its heading focused, for states that replace the page. */
export function Notice({
	eyebrow,
	title,
	children,
}: {
	eyebrow: string;
	title: string;
	children: ReactNode;
}) {
	const headingRef = useRef<HTMLHeadingElement | null>(null);
	useEffect(() => {
		headingRef.current?.focus();
	}, [title]);

	return (
		<div className="ci-notice">
			<p className="ci-notice__eyebrow">{eyebrow}</p>
			<h1 ref={headingRef} tabIndex={-1} className="ci-notice__title">
				{title}
			</h1>
			{children}
		</div>
	);
}

/**
 * The request's id, short enough to read out, with a button that copies all of
 * it. Quoted in a report, it finds the server's log line and trace.
 */
export function Reference({ id }: { id: string }) {
	const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
	const onCopy = () => {
		// No clipboard (plain HTTP) or a refused write: show the whole id, selectable, instead.
		if (!navigator.clipboard) return setCopy("failed");
		navigator.clipboard.writeText(id).then(
			() => setCopy("copied"),
			() => setCopy("failed"),
		);
	};
	if (copy === "failed") {
		return (
			<p className="ci-notice__reference">
				Reference: <code className="ci-notice__reference-full">{id}</code>
			</p>
		);
	}
	return (
		<p className="ci-notice__reference">
			Reference: <code>{id.slice(0, 8)}</code>
			<button type="button" className="ci-notice__copy" onClick={onCopy} aria-label={copy === "copied" ? "Reference copied" : "Copy the reference"}>
				{copy === "copied" ? "Copied" : "Copy"}
			</button>
		</p>
	);
}
