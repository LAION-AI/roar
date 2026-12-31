# LAION ROAR 2027 author kit: build both editions of a paper from one source.
#   make            human + agent edition (and the .roar.json manifest)
#   make human      paper-human.pdf
#   make agent      paper-agent.pdf + paper-agent.roar.json, and paper-agent.txt (needs pdftotext)
#   make review     human edition with line numbers
#   make check      build, then check the submission with roar_check.py
#   make log-edit   add a person's commit to the generation log (the latest, or COMMIT="3f9c1a2 8be01d4")
#   make smoke      small offline experiment
#   make reproduce  full experiment, compare metrics and deterministic files
#   make verify     run both modes, build the paper and check it
#   make submission run the pipeline and pin a clean, non-example submission
#   make clean      remove build files
# Use another file name with: make PAPER=mypaper

PAPER   ?= paper
LATEXMK ?= latexmk -pdf -interaction=nonstopmode -halt-on-error -file-line-error
PYTHON  ?= python3
COMMIT  ?= HEAD

.PHONY: all human agent review check log-edit smoke reproduce verify submission pin clean

all: human agent

human:
	$(LATEXMK) -jobname=$(PAPER)-human $(PAPER).tex

# The agent edition is plain text: paper-agent.txt. The PDF is the same text, rendered.
agent:
	$(LATEXMK) -jobname=$(PAPER)-agent -usepretex='\def\roarmode{agent}' $(PAPER).tex
	sh agent-text.sh $(PAPER)

review:
	$(LATEXMK) -jobname=$(PAPER)-review -usepretex='\def\roarreview{}' $(PAPER).tex

check: all
	$(PYTHON) roar_check.py --paper $(PAPER) $(ROAR_CHECK_FLAGS)

log-edit:
	$(PYTHON) roar_check.py --paper $(PAPER) --log-edit $(COMMIT)

smoke:
	$(PYTHON) roar_reproduce.py smoke

reproduce:
	$(PYTHON) roar_reproduce.py full

# Always run the experiment before compiling, even under make -j.
verify: smoke
	$(MAKE) reproduce
	$(MAKE) check

pin: all
	$(PYTHON) roar_check.py --paper $(PAPER) --pin --submission

submission: smoke
	$(MAKE) reproduce
	$(MAKE) pin

clean:
	for job in human agent review; do latexmk -C -jobname=$(PAPER)-$$job $(PAPER).tex; done
	rm -f $(PAPER)-*.roar.json $(PAPER)-*.bbl $(PAPER)-agent.txt
