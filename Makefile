.PHONY: dev init proof

dev:
	code .
	bundle exec jekyll serve

init:
	bundle install
	npm install
	pre-commit install

proof:
	bundle exec jekyll build
	ruby scripts/runHtmlProofer.rb
	node scripts/verifyLinks.mjs $(LINK_CHECK_ARGS)
