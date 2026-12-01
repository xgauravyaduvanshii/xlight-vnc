all:
.PHONY: update-po update-js update-pot
.PHONY: FORCE

LINGUAS := cs de el es fr hr hu it ja ko nl pl pt_BR ru sv tr uk zh_CN zh_TW

VERSION := $(shell grep '"version"' ../package.json | cut -d '"' -f 4)

POFILES := $(addsuffix .po,$(LINGUAS))
JSONFILES := $(addprefix ../app/locale/,$(addsuffix .json,$(LINGUAS)))

update-po: $(POFILES)
update-js: $(JSONFILES)

%.po: FORCE
	msgmerge --update --lang=$* $@ xlight-vnc.pot
../app/locale/%.json: FORCE
	./po2js $*.po $@

update-pot:
	xgettext --output=xlight-vnc.js.pot \
		--copyright-holder="The noVNC authors" \
		--package-name="xLight VNC" \
		--package-version="$(VERSION)" \
		--msgid-bugs-address="https://github.com/xgauravyaduvanshii/xlight-vnc/issues" \
		--add-comments=TRANSLATORS: \
		--from-code=UTF-8 \
		--sort-by-file \
		../app/*.js \
		../core/*.js \
		../core/input/*.js
	./xgettext-html --output=xlight.html.pot \
		../xlight.html
	msgcat --output-file=xlight-vnc.pot \
		--sort-by-file xlight-vnc.js.pot xlight.html.pot
	rm -f xlight-vnc.js.pot xlight.html.pot
