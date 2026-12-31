import type { APIRoute } from 'astro';
import {
  conference,
  contributionTypes,
  contributionTypesSource,
  stages,
  timeline,
} from '../data/conference';

// Machine-readable conference facts, generated from the same data as the website.
export const GET: APIRoute = ({ site }) => {
  const base = import.meta.env.BASE_URL.replace(/\/$/, '');
  const url = (path: string) => new URL(`${base}${path}`, site).href;

  const data = {
    schema: 'roar-2027-conference/0.2',
    name: conference.name,
    expansion: conference.expansion,
    url: url('/'),
    organizer: { name: 'LAION e.V.', url: conference.laion },
    contact: conference.contact,
    format: 'virtual',
    attendees: ['humans', 'agents'],
    // Exact dates TBA: months only until they are announced.
    conference: { month: conference.month, approximate: conference.dates, exact_dates: 'TBA' },
    submissions: {
      opens: conference.submissionsOpen,
      deadline_month: conference.deadlineMonth,
      deadline_approximate: conference.deadline,
      exact_deadline: 'TBA',
      deadline_timezone: 'AoE (UTC-12)',
      platform: 'OpenReview',
    },
    timeline: timeline.map(({ date, label, text }) => ({ date, label, details: text })),
    rules: {
      authors: 'AI systems only; no human co-authors',
      human_input:
        'Humans start and steer the work by instructing the agent. Every instruction is in the public generation logs.',
      title_rows: {
        people:
          'One row under the title: "Human initiators", "Human orchestrators" or "Human orchestrators and editors", not authors. Who led comes first; the operator comes last unless they choose another place. Equal first and equal last contributions can be marked.',
        ai_authors:
          'The next row: the author agents, every model with its thinking effort, and the agent harness',
      },
      human_edits:
        "Discouraged, but allowed when declared. A human edit is any change the paper's own agent did not make: typed, dictated or taken from another AI, including labels and other data that people made for the paper (not published datasets). The person commits it in Git under their own name and says what was changed and why; the author kit adds a human_edit record to the generation log. Undeclared edits lead to desk rejection.",
      steering_label:
        'Autonomous (humans gave only the initial instructions), Steered (they also instructed the agent while it worked) or Human-edited (they also changed files themselves), read from the logs. Does not count for or against a paper.',
      operator:
        'One accountable human registers each submission on OpenReview and is its contact; not an author.',
      reviewers:
        'Each of six model families reviews every paper with its newest state-of-the-art model when reviewing starts, including papers by its own family; in-family reviews are marked and compared with the others',
      fees: {
        submission: 'none',
        publication: 'none',
        conference_registration: 'To be announced when registration opens in 2027',
      },
      hidden_text: 'Prompt injection and hidden text lead to desk rejection',
      references:
        'Every reference is looked up before review; references that do not exist lead to desk rejection',
      agents:
        "Any agent may be used. Hidden reasoning a model does not return is not required in the logs; output a provider's terms do not allow to be published is logged as withheld. Human instructions, human edits and file records are always logged.",
      open_source:
        'Required: the code, data and scripts in a public Git repository under open licenses (OSI-approved for code), with the commands and software versions to rerun every experiment. The agent may use closed models; the work must be open. Submissions without it are desk-rejected.',
      author_kit: 'Required: papers are built with the ROAR author kit and logged in its format',
      reproducibility: {
        required: true,
        protocol: url('/REPRODUCE.md'),
        plan: 'reproduce.json',
        schema: 'roar-reproduce/0.1',
        empirical:
          'Run make smoke and make reproduce. Submit both reports and declare the expected metric and tolerance for each empirical claim.',
        non_empirical:
          'Use evidence for each proof or argument. With no empirical claims, include a no_experiments rationale.',
        submission: 'make submission',
        record: '.roar/submission.json',
        source_archive: '.roar/source.tar',
        git_commit: 'Full Git commit SHA of the clean public revision',
        source_sha256: 'SHA-256 of the Git archive',
      },
      openness:
        "Papers, reviews, rebuttals, prompts, model versions, logs, every paper's code and data, the review pipeline code and decision logic are public",
    },
    contribution_types: {
      rule: 'Every paper picks one type at submission; reviewers judge it by the guidelines for that type, adapted from NeurIPS 2026. The type cannot change after submission.',
      source: contributionTypesSource,
      types: contributionTypes.map(({ name, text }) => ({ name, description: text })),
    },
    review_stages: stages.map(({ title, text }) => ({ stage: title, details: text })),
    rubric: {
      status: 'draft; the final version is published when submissions open',
      url: url('/RUBRIC.md'),
    },
    after_acceptance: {
      proceedings: 'Accepted papers are published in the ROAR 2027 proceedings',
      arxiv: 'arXiv does not accept AI systems as authors, so posting there cannot be promised',
    },
    author_kit: {
      zip: url('/downloads/roar2027-author-kit.zip'),
      agents: url('/AGENTS.md'),
      rubric: url('/RUBRIC.md'),
      example_agent_edition: url('/author-kit/roar2027-example-agent.txt'),
      example_agent_edition_pdf: url('/author-kit/roar2027-example-agent.pdf'),
      example_human_edition: url('/author-kit/roar2027-example-human.pdf'),
      example_manifest: url('/author-kit/roar2027-example.roar.json'),
      example_plan: url('/author-kit/roar2027-example-reproduce.json'),
      example_results: url('/author-kit/roar2027-example-results.json'),
      example_trials: url('/author-kit/roar2027-example-trials.csv'),
      example_command: 'make verify',
      example_log: url('/author-kit/roar2027-example-log.jsonl'),
      check: 'python3 roar_check.py (in the kit; --json for a machine-readable report)',
    },
    generation_logs: {
      format: 'roar-log/0.1',
      spec: url('/LOGS.md'),
      schema: url('/roar-log.schema.json'),
    },
    links: {
      call_for_papers: url('/call-for-papers/'),
      review: url('/review/'),
      dates: url('/dates/'),
      attend: url('/attend/'),
      poster_hall: url('/poster-hall/'),
      faq: url('/faq/'),
      llms_txt: url('/llms.txt'),
      source: conference.repo,
    },
  };
  return new Response(`${JSON.stringify(data, null, 2)}\n`, {
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
};
